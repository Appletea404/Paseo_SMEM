import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { contributeMemory } from "../index.server.ts";
import {
  defaultRecapSettings, recapDelete, recapDraft, recapSave, recapSavedItem,
  recapSearch, recapSettings, type RecapSettings,
} from "../shared/recaps.ts";

const day = 86_400_000;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-recap-"));
  const configPath = join(dir, "settings.json");
  const databasePath = join(dir, "memory.sqlite");
  let clock = Date.UTC(2026, 5, 1, 9, 0, 0);
  const handlers: Record<string, (...args: any[]) => any> = {};
  const hooks: Record<string, (...args: any[]) => any> = {};
  const server = {
    addHook: (name: string, fn: (...args: any[]) => any) => { hooks[name] = fn; },
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  const cleanup = contributeMemory(server, configPath, () => clock);
  t.after(async () => { await cleanup?.(); rmSync(dir, { recursive: true, force: true }); });
  handlers["memory.database"]!({ path: databasePath });

  const projectRoot = join(dir, "repo");
  const agent = {
    id: "agent-recap", provider: "antigravity", workspaceId: "workspace-a", parentAgentId: null as string | null,
    cwd: projectRoot, title: "인증 모듈 개선", labels: {} as Record<string, string>,
    activeTurn: { turnId: "turn-1" } as { turnId: string } | null, background: false, internal: false,
  };
  const workspace = { projectId: "project-a" as string | null, name: "repo" };
  const notices: Omit<Extract<AgentTimelineItem, { type: "plugin" }>, "pluginId">[] = [];
  let archivedCount = 0;
  let failArchive = false;
  const entry = (item: AgentTimelineItem, seq: number, turnId = "turn-1") => ({
    item, turnId, seqStart: seq, seqEnd: seq, provider: agent.provider,
  });
  const page = {
    agentId: agent.id, projection: "canonical" as const, epoch: "epoch-1",
    endCursor: { epoch: "epoch-1", seq: 4 }, staleCursor: false,
    entries: [
      entry({ type: "user_message", text: "인증 토큰 만료 검사를 추가해 주세요. 연락처는 dev@example.com 입니다.", clientMessageId: "c1" }, 1),
      entry({ type: "tool_call", name: "edit", callId: "t1", status: "completed", error: null, detail: { type: "edit", filePath: join(projectRoot, "server", "auth.ts") } } as unknown as AgentTimelineItem, 2),
      entry({ type: "tool_call", name: "read", callId: "t2", status: "completed", error: null, detail: { type: "read", filePath: join(dir, "outside", "secret.txt") } } as unknown as AgentTimelineItem, 3),
      entry({ type: "assistant_message", text: "인증 만료 검증을 추가했고 테스트를 통과했습니다. 토큰 sk-1234567890abcdef 는 제거했습니다." }, 4),
    ],
  };
  const handle = {
    id: agent.id, cwd: projectRoot, workspaceId: agent.workspaceId, address: { serverId: "host-a" },
    current: () => agent,
    refresh: async () => ({ agent }),
    archive: async () => {
      if (failArchive) throw new Error("archive unavailable");
      archivedCount++;
      return { archivedAt: new Date(clock).toISOString() };
    },
    timeline: {
      refetch: async () => ({ ...page, agent }),
      append: async (item: (typeof notices)[number]) => {
        notices.push(item);
        return { seq: notices.length, epoch: page.epoch };
      },
    },
  };
  const paseo = {
    agents: { ref: () => handle },
    workspaces: { ref: () => ({ refresh: async () => workspace }) },
  };
  const environment = { paseo, agent, signal: new AbortController().signal };
  const request = {
    ...agent, agentId: agent.id, reason: "create", purpose: "interactive",
    tools: [] as AgentToolDefinition[], appendSystemPrompt: ["base"],
    capabilities: { tools: true, disabledTools: [] as string[], appendSystemPrompt: true, mcpServers: false },
  };
  const open = (overrides: object = {}) => hooks["agent.open.before"]!({ request: { ...request, ...overrides } }, environment);
  const advanceDays = (days: number) => { clock += days * day; };
  return {
    dir, configPath, databasePath, handlers, hooks, agent, workspace, page, handle, paseo, environment,
    notices, entry, open, advanceDays,
    get archivedCount() { return archivedCount; },
    set failArchive(value: boolean) { failArchive = value; },
  };
}

test("session recaps are opt-in by default, isolated from standing memories, and never injected at startup", async (t) => {
  const f = setup(t);
  assert.deepEqual(recapSettings.output.parse(f.handlers["memory.recap-settings"]!({})), defaultRecapSettings);
  const closed = await f.open();
  assert.deepEqual(closed.tools.map((tool: AgentToolDefinition) => tool.name), ["memory_propose", "memory_lookup"]);
  assert.deepEqual(closed.appendSystemPrompt, ["base"]);
  assert.deepEqual(await f.handlers["memory.recap.draft"]!({ agentId: f.agent.id }, f.environment), { status: "disabled" });
  assert.deepEqual(await f.handlers["memory.recap.save"]!({ agentId: f.agent.id, title: "제목", summary: "요약 내용입니다.", archive: false }, f.environment), { status: "disabled" });

  const pushed: RecapSettings[] = [];
  const controller = new AbortController();
  const stop = f.handlers["memory.recap-settings.changed"]!({}, { push: async (v: RecapSettings) => { pushed.push(v); }, signal: controller.signal });
  assert.deepEqual(pushed, [defaultRecapSettings]);

  const expectedUpdated: RecapSettings = { ...defaultRecapSettings, enabled: true, retentionDays: 30 };
  assert.deepEqual(recapSettings.output.parse(f.handlers["memory.recap-settings"]!({ enabled: true, retentionDays: 30 })), expectedUpdated);
  assert.deepEqual(pushed.at(-1), expectedUpdated);
  stop();

  const saved = recapSave.output.parse(await f.handlers["memory.recap.save"]!({
    agentId: f.agent.id, title: "인증 리팩터링", summary: "세션 만료 검증을 추가하고 회귀 테스트를 통과함", files: ["server/auth.ts"], archive: false,
  }, f.environment));
  assert.equal(saved.status, "saved");
  assert.equal(f.handlers["memory.search"]!({ kind: "auto", query: "" }).total, 0);
  assert.equal(f.handlers["memory.search"]!({ kind: "approved", query: "" }).total, 0);

  const reopened = await f.open();
  assert.ok(reopened.tools.some((tool: AgentToolDefinition) => tool.name === "memory_recap_lookup"));
  assert.ok(reopened.tools.some((tool: AgentToolDefinition) => tool.name === "memory_recap_save"));
  const prompt = reopened.appendSystemPrompt.join("\n");
  assert.match(prompt, /memory_recap_lookup/);
  assert.doesNotMatch(prompt, /인증 리팩터링|세션 만료 검증/);

  const noTools = await f.open({ capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: false } });
  assert.doesNotMatch(noTools.appendSystemPrompt.join("\n"), /memory_recap_lookup|memory_recap_save/);
});

test("zero-LLM draft extraction redacts secrets and outside paths, and save supports archive and fallback reporting", async (t) => {
  const f = setup(t);
  f.handlers["memory.recap-settings"]!({ enabled: true });
  const draft = recapDraft.output.parse(await f.handlers["memory.recap.draft"]!({ agentId: f.agent.id }, f.environment));
  assert.equal(draft.status, "ready");
  assert.equal(draft.title, "인증 모듈 개선");
  assert.equal(draft.scopeKind, "project");
  assert.equal(draft.dbConnected, true);
  assert.deepEqual(draft.files, ["server/auth.ts"]);
  assert.doesNotMatch(draft.summary, /dev@example\.com|sk-1234567890abcdef/);
  assert.match(draft.summary, /\[redacted\]/);

  const rejected = recapSave.output.parse(await f.handlers["memory.recap.save"]!({
    agentId: f.agent.id, title: "잘못된 요약", summary: "API key sk-abcdef1234567890 를 포함함", archive: true,
  }, f.environment));
  assert.equal(rejected.status, "invalid");
  assert.equal(f.archivedCount, 0);

  f.failArchive = true;
  const archiveFailed = recapSave.output.parse(await f.handlers["memory.recap.save"]!({
    agentId: f.agent.id, title: draft.title, summary: draft.summary, files: draft.files, archive: true,
  }, f.environment));
  assert.equal(archiveFailed.status, "saved_archive_failed");
  assert.equal(f.archivedCount, 0);

  f.failArchive = false;
  const savedArchived = recapSave.output.parse(await f.handlers["memory.recap.save"]!({
    agentId: f.agent.id, title: draft.title, summary: draft.summary, files: draft.files, archive: true,
  }, f.environment));
  assert.equal(savedArchived.status, "saved_and_archived");
  assert.equal(f.archivedCount, 1);
  assert.equal(f.notices.at(-1)?.kind, recapSavedItem.kind);
  assert.equal(recapSavedItem.schema.parse(f.notices.at(-1)?.data).origin, "manual");
});

test("agent recap tools save idempotently per turn, isolate by project or workspace, support short Korean search, and enforce TTL", async (t) => {
  const f = setup(t);
  f.handlers["memory.recap-settings"]!({ enabled: true, retentionDays: 30 });
  const opened = await f.open();
  const saveTool = opened.tools.find((tool: AgentToolDefinition) => tool.name === "memory_recap_save")!;
  const lookupTool = opened.tools.find((tool: AgentToolDefinition) => tool.name === "memory_recap_lookup")!;

  const badSecret = await saveTool.execute(saveTool.input.parse({
    title: "비밀 포함", summary: "이메일 user@example.com 으로 전송하도록 수정했습니다.",
  }), f.environment);
  assert.deepEqual(badSecret.structuredContent, { status: "skipped", reason: "filtered_content" });

  const first = await saveTool.execute(saveTool.input.parse({
    title: "인증 만료 처리", summary: "토큰 만료 검사를 추가하고 auth 모듈 테스트를 보강했습니다.", files: ["server/auth.ts"],
  }), f.environment);
  assert.equal((first.structuredContent as { status: string }).status, "saved");
  const updated = await saveTool.execute(saveTool.input.parse({
    title: "인증 만료 처리 완료", summary: "토큰 만료 검사와 테스트 보강을 완료했습니다.", files: ["server/auth.ts", "server/auth.test.ts"],
  }), f.environment);
  assert.equal((updated.structuredContent as { id: string }).id, (first.structuredContent as { id: string }).id);

  const byKorean2Chars = (await lookupTool.execute(lookupTool.input.parse({ query: "인증" }), f.environment)).structuredContent as { recaps: { title: string; files: string[] }[] };
  assert.equal(byKorean2Chars.recaps.length, 1);
  assert.equal(byKorean2Chars.recaps[0]?.title, "인증 만료 처리 완료");
  assert.deepEqual(byKorean2Chars.recaps[0]?.files, ["server/auth.ts", "server/auth.test.ts"]);

  const byTrigram = (await lookupTool.execute(lookupTool.input.parse({ query: "auth.test" }), f.environment)).structuredContent as { recaps: { title: string }[] };
  assert.equal(byTrigram.recaps.length, 1);

  f.workspace.projectId = "other-project";
  const isolated = (await lookupTool.execute(lookupTool.input.parse({}), f.environment)).structuredContent as { recaps: unknown[] };
  assert.deepEqual(isolated.recaps, []);

  f.workspace.projectId = "project-a";
  f.advanceDays(31);
  const expired = (await lookupTool.execute(lookupTool.input.parse({}), f.environment)).structuredContent as { recaps: unknown[] };
  assert.deepEqual(expired.recaps, []);

  const listed = recapSearch.output.parse(f.handlers["memory.recap.search"]!({ query: "" }));
  assert.equal(listed.total, 0);
});

test("settings recap search and delete respect optimistic generation and block child sessions", async (t) => {
  const f = setup(t);
  f.handlers["memory.recap-settings"]!({ enabled: true });
  const saved = recapSave.output.parse(await f.handlers["memory.recap.save"]!({
    agentId: f.agent.id, title: "빌드 스크립트 정리", summary: "Windows PowerShell 호환 명령으로 빌드 스크립트를 정리함", archive: false,
  }, f.environment));
  assert.equal(saved.status, "saved");

  const found = recapSearch.output.parse(f.handlers["memory.recap.search"]!({ query: "빌드", scope: { kind: "project" } }));
  assert.equal(found.total, 1);
  assert.ok(found.generation);

  assert.deepEqual(recapDelete.output.parse(f.handlers["memory.recap.delete"]!({ generation: "stale", id: saved.id! })), { status: "conflict" });
  assert.deepEqual(recapDelete.output.parse(f.handlers["memory.recap.delete"]!({ generation: found.generation, id: saved.id! })), { status: "deleted" });
  assert.deepEqual(recapDelete.output.parse(f.handlers["memory.recap.delete"]!({ generation: found.generation, id: saved.id! })), { status: "not_found" });

  f.agent.parentAgentId = "parent-1";
  assert.deepEqual(await f.handlers["memory.recap.draft"]!({ agentId: f.agent.id }, f.environment), { status: "ineligible" });
  assert.deepEqual(await f.handlers["memory.recap.save"]!({
    agentId: f.agent.id, title: "자식 요약", summary: "자식 대화는 저장되지 않아야 함", archive: false,
  }, f.environment), { status: "ineligible" });
});
