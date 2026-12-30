import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultRecapSettings, RECAP_HELPER_LABEL, RECAP_HELPER_PURPOSE, type RecapSettings } from "../shared/recaps.ts";
import {
  codexMcpOverrides, createRecapSummarizer, helperRestrictionsFor, leastPrivilegeModeId,
  lowestThinkingOptionId, parseRecapOutput, runRestrictedHelper,
} from "./recap-helper.ts";
import { redactRecapText } from "./recaps.ts";

test("helperRestrictionsFor enforces read-only or tool-denied restrictions per subscription CLI provider", () => {
  const claude = helperRestrictionsFor("claude", [{ id: "plan", colorTier: "planning" }, { id: "bypassPermissions", isUnattended: true }], "win32");
  assert.equal(claude.supported, true);
  assert.equal(claude.modeId, "plan");
  assert.ok(Array.isArray(claude.options?.disallowedTools));
  assert.equal((claude.options?.sandbox as { failIfUnavailable?: boolean })?.failIfUnavailable, false);

  const codex = helperRestrictionsFor("codex", [{ id: "auto" }, { id: "auto-review" }, { id: "full-access", isUnattended: true }], "linux");
  assert.equal(codex.supported, true);
  assert.equal(codex.options?.sandbox_mode, "read-only");
  assert.equal(codex.options?.approval_policy, "never");
  assert.ok(codex.mcpServers?.paseo);

  const antigravity = helperRestrictionsFor("antigravity", [{ id: "default", colorTier: "safe" }, { id: "plan", colorTier: "planning" }, { id: "full-access", isUnattended: true }], "win32");
  assert.equal(antigravity.supported, true);
  assert.equal(antigravity.modeId, "plan");
  assert.ok(antigravity.mcpServers?.paseo);

  assert.deepEqual(helperRestrictionsFor("pi", []), { supported: false });
  assert.equal(leastPrivilegeModeId("custom", [{ id: "yolo", isUnattended: true }]), undefined);
});

test("codexMcpOverrides neutralizes both HTTP and stdio user MCP servers", () => {
  const toml = `
[mcp_servers.github]
url = "https://mcp.github.example/sse"

[mcp_servers."my-local"]
command = "node"
args = ["server.js"]
`;
  const overrides = codexMcpOverrides(toml, "linux");
  assert.deepEqual(overrides.github, { type: "http", url: "http://127.0.0.1:9/mcp" });
  assert.deepEqual(overrides["my-local"], { type: "stdio", command: "/usr/bin/false", args: [] });
});

test("parseRecapOutput handles fenced JSON, plain text fallback, and redaction", () => {
  const fenced = parseRecapOutput(
    '```json\n{"title":"인증 만료 검증 추가","summary":"세션 만료 로직을 보강했고 연락처 dev@example.com 은 제외함"}\n```',
    "기본 제목",
    redactRecapText,
  );
  assert.equal(fenced.title, "인증 만료 검증 추가");
  assert.doesNotMatch(fenced.summary, /dev@example\.com/);
  assert.match(fenced.summary, /\[redacted\]/);

  const plain = parseRecapOutput("빌드 오류 수정\nWindows 경로 이슈를 해결했습니다.", "기본 제목", redactRecapText);
  assert.deepEqual(plain, { title: "빌드 오류 수정", summary: "Windows 경로 이슈를 해결했습니다." });
  assert.equal(lowestThinkingOptionId([{ id: "high" }, { id: "low" }, { id: "off" }]), "off");
  assert.equal(lowestThinkingOptionId([{ id: "high" }, { id: "low" }]), "low");
});

test("runRestrictedHelper immediately denies any tool permission raised by a helper agent", async () => {
  const denied: string[] = [];
  let calls = 0;
  const helper = {
    run: async () => ({ status: "permission" as const, final: { pendingPermissions: [{ id: "perm-1" }] } }),
    respondToPermission: async ({ requestId, response }: { requestId: string; response: { behavior: string } }) => {
      assert.equal(response.behavior, "deny");
      denied.push(requestId);
    },
    waitForFinish: async () => {
      calls += 1;
      return { status: "idle" as const, lastMessage: '{"title":"완료","summary":"도구 없이 요약함"}' };
    },
    refresh: async () => null,
  };
  const result = await runRestrictedHelper(helper as never, "summarize", 10_000);
  assert.equal(result.status, "idle");
  assert.deepEqual(denied, ["perm-1"]);
  assert.equal(calls, 1);
});

test("createRecapSummarizer uses configured subscription CLI model, minimizes thinking, and deletes helper afterward", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let settings: RecapSettings = {
    ...defaultRecapSettings,
    enabled: true,
    customModel: true,
    provider: "claude",
    model: "claude-haiku-4-5",
    disableThinking: true,
  };
  const createdHelpers: { config: Record<string, unknown>; labels: Record<string, string>; background: boolean }[] = [];
  let archivedWorkspace = 0;
  const deletedHelpers: string[] = [];

  const summarizer = createRecapSummarizer({
    readSettings: () => settings,
    extractFiles: () => ["server/recaps.ts"],
    redact: redactRecapText,
    helperDirectory: join(dir, "helper-cwd"),
    deleteHelper: async (id) => { deletedHelpers.push(id); },
  });

  const sourceHandle = {
    id: "agent-src",
    cwd: dir,
    workspaceId: "ws-src",
    address: { serverId: "host-a" },
    refresh: async () => ({
      agent: {
        id: "agent-src", provider: "antigravity", model: "gemini-4-neon", workspaceId: "ws-src",
        parentAgentId: null, labels: {}, background: false, internal: false, title: "원본 작업",
      },
    }),
    timeline: {
      refetch: async () => ({
        entries: [
          { seqStart: 1, item: { type: "user_message", text: "작업 요약 기능을 추가해 주세요." } },
          { seqStart: 2, item: { type: "assistant_message", text: "server/recaps.ts에 Opt-in 요약을 구현했습니다." } },
        ],
        hasOlder: false, hasNewer: false,
      }),
    },
  };

  const paseo = {
    agents: { ref: () => sourceHandle },
    workspaces: {
      ref: () => ({ refresh: async () => ({ projectId: "prj-a", name: "Paseo_SMEM" }) }),
      create: async (opts: { background?: boolean }) => {
        assert.equal(opts.background, true);
        return {
          archive: async () => { archivedWorkspace += 1; return { error: null }; },
          agents: {
            create: async (input: { config: Record<string, unknown>; labels: Record<string, string>; background: boolean }) => {
              createdHelpers.push(input);
              return {
                id: "helper-1",
                run: async () => ({
                  status: "idle",
                  lastMessage: '{"title":"Opt-in 작업 요약 구현","summary":"server/recaps.ts에 구독제 CLI 요약 기능을 추가함"}',
                }),
                waitForFinish: async () => ({ status: "idle" }),
                respondToPermission: async () => {},
                refresh: async () => null,
                archive: async () => ({ archivedAt: new Date().toISOString() }),
              };
            },
          },
        };
      },
    },
    providers: {
      snapshot: async () => ({
        entries: [{ provider: "claude", enabled: true, status: "ready", modes: [{ id: "plan", colorTier: "planning" }] }],
      }),
      listModels: async () => ({
        models: [{ id: "claude-haiku-4-5", label: "Haiku", thinkingOptions: [{ id: "off", label: "Off" }, { id: "high", label: "High" }] }],
      }),
    },
  };

  const started = summarizer.request({ agentId: "agent-src", action: "start", language: "ko" }, paseo as never);
  assert.equal(started.state, "running");

  let final = summarizer.request({ agentId: "agent-src", action: "status" }, paseo as never);
  for (let i = 0; i < 40 && final.state === "running"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    final = summarizer.request({ agentId: "agent-src", action: "status" }, paseo as never);
  }
  assert.equal(final.state, "done");
  assert.equal(final.title, "Opt-in 작업 요약 구현");
  assert.equal(final.provider, "claude");
  assert.equal(final.model, "claude-haiku-4-5");
  assert.deepEqual(final.files, ["server/recaps.ts"]);
  assert.equal(createdHelpers.length, 1);
  assert.equal(createdHelpers[0]?.background, true);
  assert.equal(createdHelpers[0]?.config.provider, "claude/claude-haiku-4-5");
  assert.equal(createdHelpers[0]?.config.modeId, "plan");
  assert.equal(createdHelpers[0]?.config.thinkingOptionId, "off");
  assert.equal(createdHelpers[0]?.labels["smem-auto"], "off");
  assert.equal(createdHelpers[0]?.labels[RECAP_HELPER_LABEL], RECAP_HELPER_PURPOSE);
  assert.equal(archivedWorkspace, 1);
  assert.deepEqual(deletedHelpers, ["helper-1"]);
});
