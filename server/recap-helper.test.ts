import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  defaultRecapSettings, RECAP_HELPER_LABEL, RECAP_HELPER_PURPOSE, recapModels, recapSummarize, type RecapSettings, type RecapSummarizeState,
} from "../shared/recaps.ts";
import {
  codexMcpOverrides, createRecapSummarizer, helperRestrictionsFor, lowestThinkingOptionId, MAX_INPUT_CHARS, MAX_RAW_MESSAGE_CHARS, MAX_TIMELINE_PAGES,
  parseRecapOutput, readRecapModelCatalog, runRestrictedHelper, type RecapSummarizerDeps,
} from "./recap-helper.ts";
import { redactRecapText, safeRecapText } from "./recaps.ts";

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

  assert.equal(antigravity.supported && helperRestrictionsFor("antigravity", [{ id: "auto" }, { id: "default", colorTier: "safe" }]).supported, true);
});

test("providers and modes outside the reviewed list are unsupported", () => {
  const unsupported: [string, { id: string; colorTier?: string; isUnattended?: boolean }[] | undefined][] = [
    ["pi", []], ["custom", [{ id: "plan", colorTier: "planning" }]], ["goose", [{ id: "chat", colorTier: "safe" }]],
    ["custom-codex", [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }]],
    ["antigravity", [{ id: "auto", colorTier: "safe" }]], ["claude", [{ id: "default", colorTier: "safe" }]],
    ["claude", undefined], ["codex", []], ["omp", [{ id: "write" }, { id: "full", isUnattended: true }]], ["opencode", [{ id: "build" }]],
    ["claude", [{ id: "plan", colorTier: "dangerous" }]], ["claude", [{ id: "plan", isUnattended: true }]],
  ];
  for (const [provider, modes] of unsupported) assert.deepEqual(helperRestrictionsFor(provider, modes), { supported: false }, provider);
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
  assert.equal(lowestThinkingOptionId([{ id: "adaptive" }]), undefined);

  for (const raw of ['{"title":"x","summary":""}', '{"title":"x"}', '```json\n{"title":"x","summary":"  "}\n```', '{"title":"x","summary":"잘린 응',
    '결과입니다: {"title":"x","summary":""}', "[]", "null"]) {
    assert.throws(() => parseRecapOutput(raw, "기본 제목", redactRecapText), /without a recap summary/, raw);
  }
  assert.equal(parseRecapOutput("설정 정리\n빈 값 {} 처리를 추가했습니다.", "기본 제목", redactRecapText).summary, "빈 값 {} 처리를 추가했습니다.");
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

type Message = { type: "user_message" | "assistant_message"; text: string };
type HelperInput = { config: Record<string, unknown>; labels: Record<string, string>; background: boolean };
const ARCHIVED_AT = "2026-06-01T00:00:00.000Z";

function fixture(t: TestContext, overrides: Partial<RecapSummarizerDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-helper-"));
  const log = {
    workspaces: 0, helpers: [] as HelperInput[], prompts: [] as string[], archived: [] as string[], deleted: [] as string[], refetches: [] as object[],
    modelQueries: 0, saved: [] as string[], skipped: [] as string[],
  };
  const state = {
    settings: { ...defaultRecapSettings, enabled: true, customModel: true, provider: "claude", model: "claude-haiku-4-5" } as RecapSettings,
    projectId: "prj-a" as string | null,
    title: "원본 작업",
    messages: [
      { type: "user_message", text: "작업 요약 기능을 추가해 주세요." },
      { type: "assistant_message", text: "server/recaps.ts에 Opt-in 요약을 구현했습니다." },
    ] as Message[],
    pageSize: Infinity,
    modes: [{ id: "plan", colorTier: "planning" }] as { id: string; colorTier: string }[],
    catalog: { models: [{ id: "claude-haiku-4-5", label: "Haiku", thinkingOptions: [{ id: "off", label: "Off" }, { id: "high", label: "High" }] }] } as
      { error?: string; models?: { id: string; label: string; isSelectable?: boolean; thinkingOptions?: { id: string; label: string }[] }[] },
    workspaceId: "ws-helper",
    createWorkspace: async () => {},
    createHelper: async () => {},
    agent: { parentAgentId: null as string | null, workspaceId: "ws-src", model: "gemini-4-neon", background: false, archivedAt: null as string | null },
    run: async (): Promise<object> => ({ status: "idle", lastMessage: '{"title":"Opt-in 작업 요약 구현","summary":"server/recaps.ts에 구독제 CLI 요약 기능을 추가함"}' }),
    archive: async (): Promise<object> => ({ archivedAt: "2026-06-01T00:00:00Z", error: null }),
  };
  const summarizer = createRecapSummarizer({
    readSettings: () => state.settings,
    extractFiles: () => ["server/recaps.ts"],
    redact: redactRecapText,
    isSafe: safeRecapText,
    helperDirectory: join(dir, "helper-cwd"),
    deleteHelper: async (id) => { log.deleted.push(id); },
    ...overrides,
  });
  t.after(async () => { await summarizer.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const source = (id: string) => ({
    id, cwd: dir, get workspaceId() { return state.agent.workspaceId; }, address: { serverId: "host-a" },
    refresh: async () => ({
      agent: {
        id, provider: "antigravity", labels: {}, internal: false, title: state.title, ...state.agent,
      },
      project: state.projectId ? { projectKey: state.projectId, workspaceName: "Paseo_SMEM" } : null,
    }),
    timeline: {
      refetch: async (options: { direction: string; cursor?: { seq: number } }) => {
        log.refetches.push(options);
        const all = state.messages.map((item, index) => ({ seqStart: index + 1, seqEnd: index + 1, item }));
        const { direction, cursor } = options;
        const pool = !cursor ? all : all.filter((entry) => direction === "after" ? entry.seqStart > cursor.seq : entry.seqStart < cursor.seq);
        const entries = direction === "after" ? pool.slice(0, state.pageSize) : pool.slice(-state.pageSize);
        const at = (seq?: number) => seq === undefined ? null : { epoch: "e", seq };
        return {
          entries, startCursor: at(entries[0]?.seqStart), endCursor: at(entries.at(-1)?.seqStart),
          hasOlder: (entries[0]?.seqStart ?? 1) > 1, hasNewer: (entries.at(-1)?.seqStart ?? all.length) < all.length,
        };
      },
    },
  });
  const paseo = {
    agents: { ref: source },
    workspaces: {
      ref: () => ({ refresh: async () => ({ projectId: state.projectId, name: "Paseo_SMEM" }) }),
      create: async (options: { background?: boolean }) => {
        assert.equal(options.background, true);
        log.workspaces++;
        await state.createWorkspace();
        const id = state.workspaceId;
        return {
          id,
          archive: async () => { log.archived.push(id); return state.archive(); },
          agents: {
            create: async (input: HelperInput) => {
              log.helpers.push(input);
              const helperId = `helper-${log.helpers.length}`;
              await state.createHelper();
              return {
                id: helperId,
                run: async (prompt: string) => { log.prompts.push(prompt); return state.run(); },
                waitForFinish: async () => ({ status: "idle" }),
                respondToPermission: async () => {},
                refresh: async () => null,
              };
            },
          },
        };
      },
    },
    providers: {
      snapshot: async () => ({ entries: [{ provider: "claude", enabled: true, status: "ready", modes: state.modes }] }),
      listModels: async () => { log.modelQueries++; return state.catalog; },
    },
  };
  function request(input: { action: "start" | "status" | "cancel"; agentId?: string; jobId?: string }) {
    const parsed = recapSummarize.input.parse({ agentId: "agent-src", ...input });
    return recapSummarize.output.parse(summarizer.request(parsed, paseo as never));
  }
  function start(agentId?: string) {
    const started = request({ action: "start", agentId: agentId ?? "agent-src" });
    assert.ok(started.state === "running");
    return started.jobId;
  }
  function archive(agentId: string) {
    state.agent.archivedAt = ARCHIVED_AT;
    summarizer.enqueueArchived({
      agentId, archivedAt: ARCHIVED_AT, paseo: paseo as never,
      check: () => {},
      save: (source) => { log.saved.push(source.agent.id); },
      skipped: (reason) => { log.skipped.push(`${agentId}: ${reason}`); },
    });
  }
  async function until(check: () => boolean) {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(check());
  }
  async function finish(jobId: string, agentId = "agent-src"): Promise<RecapSummarizeState> {
    const read = () => request({ action: "status", agentId, jobId });
    await until(() => read().state !== "running");
    return read();
  }
  async function fails(message: RegExp) {
    const result = await finish(start());
    assert.ok(result.state === "error");
    assert.match(result.error, message);
  }
  const payload = () => JSON.parse(log.prompts.at(-1)!.split("\n").at(-1)!) as { currentTitle: string | null; files: string[]; messages: { text: string }[] };
  return { summarizer, state, log, paseo, request, start, archive, until, finish, fails, payload };
}

const never = () => new Promise<object>(() => {});

test("createRecapSummarizer uses configured subscription CLI model, minimizes thinking, and deletes helper afterward", async (t) => {
  const f = fixture(t);
  const final = await f.finish(f.start());
  assert.ok(final.state === "done");
  assert.equal(final.title, "Opt-in 작업 요약 구현");
  assert.equal(final.provider, "claude");
  assert.equal(final.model, "claude-haiku-4-5");
  assert.equal(final.cleanupError, null);
  assert.deepEqual(final.files, ["server/recaps.ts"]);
  assert.equal(f.log.helpers.length, 1);
  const [helper] = f.log.helpers;
  assert.equal(helper?.background, true);
  assert.equal(helper?.config.provider, "claude/claude-haiku-4-5");
  assert.equal(helper?.config.modeId, "plan");
  assert.equal(helper?.config.thinkingOptionId, "off");
  assert.deepEqual({ ...helper?.config.toolPolicy as object, denyMessage: undefined }, { preapproved: [], unmatched: "deny", denyMessage: undefined });
  assert.equal(helper?.labels["smem-auto"], "off");
  assert.equal(helper?.labels[RECAP_HELPER_LABEL], RECAP_HELPER_PURPOSE);
  assert.deepEqual(f.log.archived, ["ws-helper"]);
  assert.deepEqual(f.log.deleted, ["helper-1"]);
});

test("the model catalog lists ready providers that cannot be restricted", async (t) => {
  const f = fixture(t);
  f.paseo.providers.snapshot = async () => ({
    entries: [
      { provider: "claude", enabled: true, status: "ready", modes: f.state.modes },
      { provider: "goose", enabled: true, status: "ready", modes: [{ id: "chat", colorTier: "safe" }] },
      { provider: "antigravity", enabled: true, status: "ready", modes: [{ id: "auto", colorTier: "moderate" }] },
      { provider: "omp", enabled: true, status: "loading", modes: [] },
    ],
  });
  const catalog = recapModels.output.parse(await readRecapModelCatalog(f.paseo as never, ""));
  assert.deepEqual(catalog.providers, ["claude", "goose", "antigravity", "omp"]);
  assert.deepEqual(catalog.unsupportedProviders, ["goose", "antigravity"]);

  f.paseo.providers.listModels = async () => { throw new Error("model query timed out"); };
  assert.deepEqual(recapModels.output.parse(await readRecapModelCatalog(f.paseo as never, "claude")),
    { ...catalog, models: [], error: "model query timed out" });
});

test("minimal thinking stops before creating a helper when the lowest level cannot be determined", async (t) => {
  const f = fixture(t);
  const model = { id: "claude-haiku-4-5", label: "Haiku" };
  f.state.catalog = { error: "catalog offline", models: [model] };
  await f.fails(/Could not load the models of "claude": catalog offline/);
  f.state.catalog = { models: [{ ...model, id: "other" }] };
  await f.fails(/not in the list of selectable models/);
  f.state.catalog = { models: [{ ...model, thinkingOptions: [{ id: "adaptive", label: "Adaptive" }] }] };
  await f.fails(/No known low thinking level/);
  assert.equal(f.log.workspaces, 0);
  assert.equal(f.log.helpers.length, 0);

  f.state.catalog = { models: [{ ...model, thinkingOptions: [] }] };
  f.state.settings.thinkingOptionId = "high";
  assert.equal((await f.finish(f.start())).state, "done");
  assert.equal("thinkingOptionId" in f.log.helpers[0]!.config, false);
});

test("a saved model or thinking level missing from the catalog stops before a workspace is created", async (t) => {
  const f = fixture(t);
  const model = { id: "claude-haiku-4-5", label: "Haiku", thinkingOptions: [{ id: "low", label: "Low" }] };
  Object.assign(f.state.settings, { disableThinking: false, thinkingOptionId: "low" });
  for (const [catalog, message] of [
    [{ error: "catalog offline" }, /Could not load the models/],
    [{}, /did not return a model catalog/],
    [{ models: [{ ...model, id: "other" }] }, /not in the list of selectable models/],
    [{ models: [{ ...model, isSelectable: false }] }, /not in the list of selectable models/],
    [{ models: [{ ...model, thinkingOptions: [] }] }, /Thinking level "low" is not available/],
    [{ models: [{ ...model, thinkingOptions: [{ id: "high", label: "High" }] }] }, /Thinking level "low" is not available/],
  ] as [typeof f.state.catalog, RegExp][]) {
    f.state.catalog = catalog;
    await f.fails(message);
  }
  assert.equal(f.log.workspaces, 0);

  f.state.catalog = { models: [model] };
  assert.equal((await f.finish(f.start())).state, "done");
  assert.equal(f.log.helpers[0]?.config.thinkingOptionId, "low");
  f.state.settings.thinkingOptionId = "";
  assert.equal((await f.finish(f.start())).state, "done");
  assert.equal("thinkingOptionId" in f.log.helpers[1]!.config, false);
});

test("the conversation's own model is looked up only to minimize thinking and may be a hidden alias", async (t) => {
  const f = fixture(t);
  f.paseo.providers.snapshot = async () => ({ entries: [{ provider: "antigravity", enabled: true, status: "ready", modes: f.state.modes }] });
  Object.assign(f.state.settings, { customModel: false, disableThinking: false });
  assert.equal((await f.finish(f.start())).state, "done");
  assert.equal(f.log.modelQueries, 0);
  f.state.settings.disableThinking = true;
  f.state.catalog = { models: [{ id: f.state.agent.model, label: "Gemini", isSelectable: false }] };
  assert.equal((await f.finish(f.start())).state, "done");
  assert.equal(f.log.modelQueries, 1);
});

test("automatic recaps run one at a time in order and leave a slot for a manual one", async (t) => {
  const f = fixture(t);
  const releases: (() => void)[] = [];
  const { run } = f.state;
  f.state.run = async () => { await new Promise<void>((resolve) => { releases.push(resolve); }); return run(); };
  for (const id of ["auto-1", "auto-2", "auto-3"]) f.archive(id);
  await f.until(() => releases.length === 1);
  const manual = f.start("manual-1");
  await f.until(() => releases.length === 2);
  assert.equal(f.log.helpers.length, 2);
  releases[1]!();
  assert.equal((await f.finish(manual, "manual-1")).state, "done");
  assert.deepEqual(f.log.saved, []);
  assert.equal(f.log.helpers.length, 2);
  for (const index of [0, 2, 3]) {
    await f.until(() => releases.length > index);
    releases[index]!();
  }
  await f.until(() => f.log.saved.length === 3);
  assert.deepEqual(f.log.saved, ["auto-1", "auto-2", "auto-3"]);
  assert.deepEqual(f.log.skipped, []);
});

test("an automatic recap waits for a slot while two manual ones are running", async (t) => {
  const f = fixture(t);
  const { run } = f.state;
  f.state.run = never;
  const jobId = f.start("manual-1");
  f.start("manual-2");
  await f.until(() => f.log.prompts.length === 2);
  f.archive("auto-1");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.log.helpers.length, 2);
  assert.deepEqual(f.log.skipped, []);
  f.state.run = run;
  f.request({ action: "cancel", agentId: "manual-1", jobId });
  await f.until(() => f.log.saved.length === 1);
  assert.deepEqual(f.log.skipped, []);
});

test("the automatic queue ignores duplicates, has a limit, and is emptied by a cancel", async (t) => {
  const f = fixture(t);
  const { run } = f.state;
  f.state.run = never;
  f.archive("auto-1");
  f.archive("auto-1");
  await f.until(() => f.log.prompts.length === 1);
  f.archive("auto-1");
  for (let i = 2; i <= 20; i++) f.archive(`auto-${i}`);
  f.archive("auto-20");
  assert.deepEqual(f.log.skipped, []);
  f.archive("auto-21");
  assert.equal(f.log.skipped.length, 1);
  assert.match(f.log.skipped[0]!, /^auto-21: Too many/);

  f.summarizer.cancelArchived("turned off");
  await f.until(() => f.log.skipped.length === 2);
  assert.equal(f.log.skipped[1], "auto-1: turned off");
  assert.deepEqual(f.log.deleted, ["helper-1"]);
  f.state.run = run;
  f.archive("auto-22");
  await f.until(() => f.log.saved.length === 1);
  assert.deepEqual(f.log.saved, ["auto-22"]);
  assert.equal(f.log.helpers.length, 2);
});

test("a finished automatic recap is saved even when cleanup outlasts the time limit", async (t) => {
  const f = fixture(t, { timeoutMs: 300 });
  f.state.archive = async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return { archivedAt: ARCHIVED_AT, error: null };
  };
  f.archive("auto-1");
  await f.until(() => f.log.saved.length + f.log.skipped.length === 1);
  assert.deepEqual(f.log.saved, ["auto-1"]);
});

test("the helper never runs in the source workspace", async (t) => {
  const f = fixture(t);
  f.state.projectId = null;
  await f.fails(/belong to a project/);
  assert.equal(f.log.workspaces, 0);
  f.state.projectId = "prj-a";
  f.state.createWorkspace = async () => { throw new Error("workspace limit"); };
  await f.fails(/workspace limit/);
  f.state.createWorkspace = async () => {};
  f.state.workspaceId = "ws-src";
  await f.fails(/separate workspace/);
  assert.equal(f.log.helpers.length, 0);
  assert.deepEqual(f.log.archived, []);
});

test("settings and project are checked again before anything is sent", async (t) => {
  const f = fixture(t);
  const { listModels } = f.paseo.providers;
  f.paseo.providers.listModels = async () => { f.state.settings.enabled = false; return listModels(); };
  await f.fails(/disabled/);
  f.state.settings.enabled = true;
  f.paseo.providers.listModels = async () => { f.state.projectId = "prj-b"; return listModels(); };
  await f.fails(/moved to another workspace/);
  assert.equal(f.log.workspaces, 0);
});

test("the prompt contains no secrets from the title or messages, and unremovable text stops the request", async (t) => {
  const f = fixture(t);
  f.state.title = "배포 token=title-secret-1";
  f.state.messages = [
    { type: "user_message", text: "비밀번호는 hunter2! 이고 a@example.com, b@example.com 으로 보내줘" },
    { type: "assistant_message", text: String.raw`C:\Users\Hong Gil\key.pem 와 /home/dev/app 을 sk-abcdef123456 로 확인했습니다.` },
  ];
  assert.equal((await f.finish(f.start())).state, "done");
  assert.doesNotMatch(f.log.prompts[0]!, /title-secret|hunter2|example\.com|Hong|key\.pem|home\/dev|sk-abcdef/);
  assert.match(f.payload().currentTitle!, /배포 \[redacted\]/);

  const unsafe = fixture(t, { isSafe: (text) => !text.includes("보내면 안 됨") });
  unsafe.state.messages[1]!.text = "보내면 안 됨";
  await unsafe.fails(/Nothing was sent/);
  unsafe.state.messages[1]!.text = "정상";
  unsafe.state.title = "보내면 안 됨";
  await unsafe.fails(/Nothing was sent/);
  assert.equal(unsafe.log.workspaces, 0);
});

test("input stays within the character budget and the page limit per direction", async (t) => {
  const f = fixture(t);
  f.state.messages = [
    { type: "user_message", text: `첫 요청 ${"가".repeat(3000)}` },
    ...Array.from({ length: 60 }, (_, index): Message => ({ type: "assistant_message", text: `답변${index} ${"나".repeat(3000)}` })),
  ];
  assert.equal((await f.finish(f.start())).state, "done");
  const { messages } = f.payload();
  const { length } = f.log.prompts[0]!;
  assert.ok(length <= MAX_INPUT_CHARS && length > MAX_INPUT_CHARS - 1300, String(length));
  assert.match(messages[0]!.text, /^첫 요청/);
  assert.match(messages.at(-1)!.text, /^답변59/);

  f.state.pageSize = 1;
  f.log.refetches.length = 0;
  assert.equal((await f.finish(f.start())).state, "done");
  const projected = f.log.refetches.filter((options) => (options as { projection: string }).projection === "projected") as { direction: string }[];
  assert.equal(projected.filter(({ direction }) => direction === "after").length, MAX_TIMELINE_PAGES);
  assert.equal(projected.filter(({ direction }) => direction !== "after").length, MAX_TIMELINE_PAGES);
});

test("the final prompt stays within the limit when JSON escaping expands the text", async (t) => {
  // Lone surrogates grow from one character to six, quotes and newlines to two.
  for (const noise of ['"', "\n\"", "\\n", "\ud800"]) {
    const f = fixture(t, { extractFiles: () => Array.from({ length: 12 }, (_, i) => `${i}${noise.repeat(250)}`), redact: (text) => text, isSafe: () => true });
    f.state.title = noise.repeat(300);
    f.state.messages = Array.from({ length: 40 }, (_, i): Message => ({ type: i % 8 ? "assistant_message" : "user_message", text: `메시지${i} ${noise.repeat(3000)}` }));
    assert.equal((await f.finish(f.start())).state, "done");
    assert.ok(f.log.prompts[0]!.length <= MAX_INPUT_CHARS, String(f.log.prompts[0]!.length));
    assert.match(f.payload().messages[0]!.text, /^메시지0/);
  }
});

test("oversized messages are cut before redaction runs", async (t) => {
  const seen: number[] = [];
  const f = fixture(t, { redact: (text) => { seen.push(text.length); return redactRecapText(text); } });
  f.state.messages[0]!.text = "가 ".repeat(500_000);
  assert.equal((await f.finish(f.start())).state, "done");
  assert.equal(Math.max(...seen), MAX_RAW_MESSAGE_CHARS);
});

test("changes made while the workspace or helper is created stop the run and clean up", async (t) => {
  for (const step of ["createWorkspace", "createHelper"] as const) {
    for (const [message, change] of [
      [/disabled/, (f) => { f.state.settings.enabled = false; }],
      [/Child or background/, (f) => { f.state.agent.parentAgentId = "parent-1"; }],
      [/Child or background/, (f) => { f.state.agent.background = true; }],
      [/moved to another workspace/, (f) => { f.state.agent.workspaceId = "ws-other"; }],
      [/recap model changed/, (f) => { f.state.settings.model = "claude-opus"; }],
      [/recap model changed/, (f) => { f.state.settings.customModel = false; }],
    ] as [RegExp, (f: ReturnType<typeof fixture>) => void][]) {
      const f = fixture(t);
      f.state[step] = async () => change(f);
      await f.fails(message);
      assert.equal(f.log.prompts.length, 0);
      assert.deepEqual(f.log.archived, ["ws-helper"]);
      assert.deepEqual(f.log.deleted, ["helper-1"]);
    }
  }
});

test("changing recap settings stops running jobs and reports the reason", async (t) => {
  const f = fixture(t);
  f.state.run = never;
  const jobId = f.start();
  await f.until(() => f.log.prompts.length === 1);
  f.summarizer.cancelAll();
  const stopped = await f.finish(jobId);
  assert.ok(stopped.state === "error");
  assert.match(stopped.error, /settings changed/);
  assert.deepEqual(f.log.deleted, ["helper-1"]);
});

test("canceling stops the job, cleans up its helper, and ignores other job IDs", async (t) => {
  const f = fixture(t);
  f.state.run = never;
  const jobId = f.start();
  assert.equal(f.start(), jobId);
  await f.until(() => f.log.prompts.length === 1);
  assert.deepEqual(f.request({ action: "status", jobId: "other" }), { state: "idle" });
  assert.deepEqual(f.request({ action: "cancel", jobId: "other" }), { state: "idle" });
  assert.equal(f.request({ action: "status", jobId }).state, "running");
  assert.deepEqual(f.request({ action: "cancel", jobId }), { state: "idle" });
  assert.deepEqual(f.request({ action: "status", jobId }), { state: "idle" });
  await f.until(() => f.log.deleted.length === 1);
  assert.deepEqual(f.log.archived, ["ws-helper"]);
});

test("canceling while the workspace is created archives it without starting a helper", async (t) => {
  const f = fixture(t);
  let release = () => {};
  f.state.createWorkspace = () => new Promise<void>((resolve) => { release = resolve; });
  const jobId = f.start();
  await f.until(() => f.log.workspaces === 1);
  f.request({ action: "cancel", jobId });
  release();
  await f.until(() => f.log.archived.length === 1);
  assert.equal(f.log.helpers.length, 0);
});

test("a job that exceeds the total time ends with an error and is cleaned up", async (t) => {
  const f = fixture(t, { timeoutMs: 150 });
  f.state.run = never;
  await f.fails(/timeout/);
  assert.deepEqual(f.log.deleted, ["helper-1"]);
  const reading = fixture(t, { timeoutMs: 50 });
  reading.paseo.providers.listModels = never as never;
  await reading.fails(/timeout/);
  assert.equal(reading.log.workspaces, 0);
});

test("a third simultaneous job is rejected until another one has been cleaned up", async (t) => {
  const f = fixture(t);
  f.state.run = never;
  const first = f.start("agent-1");
  f.start("agent-2");
  const rejected = f.request({ action: "start", agentId: "agent-3" });
  assert.ok(rejected.state === "error");
  await f.until(() => f.log.prompts.length === 2);
  assert.equal(f.log.helpers.length, 2);
  f.request({ action: "cancel", agentId: "agent-1", jobId: first });
  await f.until(() => f.log.deleted.length === 1);
  f.start("agent-3");
});

test("stuck workspace or helper creation releases its slot on timeout or cancel and is reclaimed when it finishes late", async (t) => {
  for (const step of ["createWorkspace", "createHelper"] as const) {
    for (const ending of ["timeout", "cancel"] as const) {
      const f = fixture(t, ending === "timeout" ? { timeoutMs: 80 } : {});
      const releases: (() => void)[] = [];
      f.state[step] = () => new Promise<void>((resolve) => { releases.push(resolve); });
      const ids = ["agent-1", "agent-2"].map((agentId) => ({ agentId, jobId: f.start(agentId) }));
      await f.until(() => releases.length === 2);
      if (ending === "timeout") for (const { agentId, jobId } of ids) assert.equal((await f.finish(jobId, agentId)).state, "error");
      else for (const target of ids) f.request({ action: "cancel", ...target });
      f.state[step] = async () => {};
      let third = "";
      await f.until(() => {
        const started = f.request({ action: "start", agentId: "agent-3" });
        if (started.state === "running") third = started.jobId;
        return Boolean(third);
      });
      assert.equal((await f.finish(third, "agent-3")).state, "done");

      const before = { archived: f.log.archived.length, deleted: f.log.deleted.length };
      releases.forEach((release) => release());
      await f.until(() => f.log.archived.length === before.archived + 2);
      if (step === "createHelper") {
        await f.until(() => f.log.deleted.length === before.deleted + 2);
        assert.deepEqual([...f.log.deleted].sort(), ["helper-1", "helper-2", "helper-3"]);
      }
      assert.equal(f.log.prompts.length, 1);
    }
  }
});

test("a source workspace returned too late is never archived", async (t) => {
  const f = fixture(t);
  let release = () => {};
  f.state.workspaceId = "ws-src";
  f.state.createWorkspace = () => new Promise<void>((resolve) => { release = resolve; });
  const jobId = f.start();
  await f.until(() => f.log.workspaces === 1);
  f.request({ action: "cancel", jobId });
  release();
  await f.summarizer.dispose();
  assert.deepEqual(f.log.archived, []);
});

test("finished results expire", async (t) => {
  const f = fixture(t, { resultTtlMs: 60 });
  const jobId = f.start();
  assert.equal((await f.finish(jobId)).state, "done");
  await f.until(() => f.request({ action: "status", jobId }).state === "idle");
});

test("dispose stops running jobs, waits for cleanup, and does not hang on a stuck one", async (t) => {
  const f = fixture(t);
  f.state.run = never;
  const jobId = f.start();
  await f.until(() => f.log.prompts.length === 1);
  await f.summarizer.dispose();
  assert.deepEqual(f.log.archived, ["ws-helper"]);
  assert.deepEqual(f.log.deleted, ["helper-1"]);
  assert.deepEqual(f.request({ action: "status", jobId }), { state: "idle" });

  const stuck = fixture(t);
  stuck.state.archive = never;
  stuck.start();
  await stuck.until(() => stuck.log.archived.length === 1);
  const started = Date.now();
  await stuck.summarizer.dispose();
  assert.ok(Date.now() - started < 5_000);
});

test("cleanup failures are reported with the result or the original error", async (t) => {
  const f = fixture(t, { deleteHelper: async () => { throw new Error("cli failed"); } });
  f.state.archive = async () => ({ archivedAt: null, error: "archive refused" });
  const done = await f.finish(f.start());
  assert.ok(done.state === "done");
  assert.match(done.cleanupError!, /archive refused.*cli failed/);
  f.state.run = async () => ({ status: "error", error: "model failed" });
  await f.fails(/model failed.*archive refused.*cli failed/);

  const unarchived = fixture(t);
  unarchived.state.archive = async () => ({ archivedAt: null, error: null });
  const result = await unarchived.finish(unarchived.start());
  assert.ok(result.state === "done");
  assert.match(result.cleanupError!, /not archived/);
});

test("an empty JSON recap from the helper is an error", async (t) => {
  const f = fixture(t);
  f.state.run = async () => ({ status: "idle", lastMessage: '{"title":"x","summary":""}' });
  await f.fails(/without a recap summary/);
  assert.deepEqual(f.log.deleted, ["helper-1"]);
});
