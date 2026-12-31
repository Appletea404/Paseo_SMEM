import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import type { z, ZodType } from "zod";
import { contributeMemory } from "../index.server.ts";
import {
  defaultRecapSettings, RECAP_HELPER_LABEL, RECAP_HELPER_PURPOSE, RECAP_REQUEST_PREFIX, recapDelete, recapDraft, recapSave, recapSavedItem,
  recapSearch, recapSettings, recapSummarize, type RecapSettings,
} from "../shared/recaps.ts";
import { MemoryService } from "./memory.ts";
import { MAX_TIMELINE_PAGES, recapHelperDirectory } from "./recap-helper.ts";
import { redactRecapText, registerRecaps, safeRecapText } from "./recaps.ts";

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
  const cleanups = [async () => { await cleanup?.(); }];
  t.after(async () => { for (const clean of cleanups) await clean(); rmSync(dir, { recursive: true, force: true }); });
  handlers["memory.database"]!({ path: databasePath });

  const projectRoot = join(dir, "repo");
  const agent = {
    id: "agent-recap", provider: "antigravity", workspaceId: "workspace-a", parentAgentId: null as string | null,
    cwd: projectRoot, title: "인증 모듈 개선", labels: {} as Record<string, string>,
    activeTurn: { turnId: "turn-1" } as { turnId: string } | null, background: false, internal: false,
    status: "idle", nextTurnPending: false, waitingOn: undefined as number | undefined,
    backgroundWork: undefined as { count: number } | undefined,
  };
  const host = { id: "host-a" };
  const children: object[] = [];
  const childQueries: object[] = [];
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
    id: agent.id, cwd: projectRoot, workspaceId: agent.workspaceId, address: { get serverId() { return host.id; } },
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
    agents: {
      ref: () => handle,
      list: async (query: object) => { childQueries.push(query); return { entries: children, pageInfo: {} }; },
    },
    hosts: { list: async () => ({ self: { serverId: host.id, label: host.id }, hosts: [] }) },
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
  // Same path as a client request: input schema, handler, output schema.
  async function call<I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>, input: z.input<I>): Promise<z.output<O>> {
    return contract.output.parse(await handlers[contract.name]!(contract.input.parse(input), environment));
  }
  async function target() {
    const draft = await call(recapDraft, { agentId: agent.id });
    assert.ok(draft.status === "ready" && draft.generation);
    return { agentId: agent.id, generation: draft.generation, scope: draft.scope, requestId: draft.requestId };
  }
  async function tool(name: string, input: object, signal = environment.signal) {
    const { tools }: { tools: AgentToolDefinition[] } = await open();
    const found = tools.find((candidate) => candidate.name === name)!;
    const result = await found.execute(found.input.parse(input), { ...environment, signal } as unknown as Parameters<AgentToolDefinition["execute"]>[1]);
    return result.structuredContent as { status: string; reason?: string; id?: string; recaps: { title: string; files: string[] }[] };
  }
  function setUser(text: string, turnId = "turn-1", clientMessageId = "c1") {
    agent.activeTurn = { turnId };
    page.entries = [entry({ type: "user_message", text, clientMessageId }, 1, turnId)];
  }
  function rows() {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try { return db.prepare("SELECT id, host_id, title, summary, files FROM session_recaps ORDER BY rowid").all(); } finally { db.close(); }
  }
  return {
    dir, configPath, databasePath, handlers, hooks, server, cleanups, now: () => clock, agent, workspace, page, handle, paseo, environment,
    notices, entry, open, advanceDays, call, target, tool, setUser, rows, host, children, childQueries,
    get archivedCount() { return archivedCount; },
    set failArchive(value: boolean) { failArchive = value; },
  };
}

type ArchivedAgent = {
  archivedAt?: string | null; lastUserMessageAt?: string; provider?: string; internal?: boolean; labels?: Record<string, string>;
  project?: { projectKey: string; workspaceName: string } | null; entries?: ReturnType<typeof setup>["page"]["entries"];
};

// Registers recaps again with a fake helper cleanup, because contributeMemory would run the real CLI.
async function archiveSetup(t: TestContext) {
  const f = setup(t);
  const log = { refreshed: 0, helpers: 0, deleted: [] as string[], warnings: [] as string[] };
  t.mock.method(console, "warn", (message: string) => { log.warnings.push(message); });
  t.mock.method(console, "info", () => {});
  const memory = new MemoryService();
  memory.configure(f.databasePath);
  const recaps = registerRecaps(f.server, () => memory.database(), f.configPath, f.now, async (id) => { log.deleted.push(id); });
  f.cleanups.unshift(async () => { await recaps.dispose(); memory.close(); });
  const at = (minutes: number) => new Date(f.now() + minutes * 60_000).toISOString();
  const state = {
    workspaceActive: false,
    archivedAt: at(1),
    agents: {} as Record<string, ArchivedAgent>,
    beforeRefresh: async () => {},
    paging: (_options: { direction: string; projection: string }): object => ({}),
    run: async (): Promise<object> => ({ status: "idle", lastMessage: '{"title":"인증 만료 처리","summary":"만료 검사를 추가함"}' }),
  };
  f.agent.activeTurn = null;
  Object.assign(f.agent, { model: "haiku", provider: "claude", createdAt: at(-60), lastUserMessageAt: at(-1), archivedAt: state.archivedAt });
  const { refetch } = f.handle.timeline;
  const modes = [{ id: "plan", colorTier: "planning" }];
  Object.assign(f.paseo.agents, {
    ref: (id: string) => ({
      ...f.handle, id,
      refresh: async () => {
        log.refreshed++;
        await state.beforeRefresh();
        const { project = { projectKey: "project-a", workspaceName: "repo" }, entries: _entries, ...changes } = state.agents[id] ?? {};
        return { agent: { ...f.agent, id, ...changes }, project };
      },
      timeline: {
        ...f.handle.timeline,
        refetch: async (options: { direction: string; projection: string }) =>
          ({ ...await refetch(), entries: state.agents[id]?.entries ?? f.page.entries, ...state.paging(options) }),
      },
    }),
  });
  Object.assign(f.paseo, {
    workspaces: {
      ref: () => ({ refresh: async () => state.workspaceActive ? f.workspace : null }),
      create: async () => ({
        id: "ws-helper",
        archive: async () => ({ archivedAt: at(2), error: null }),
        agents: { create: async () => ({ id: `helper-${++log.helpers}`, run: () => state.run() }) },
      }),
    },
    providers: {
      snapshot: async () => ({ entries: ["claude", "goose"].map((provider) => ({ provider, enabled: true, status: "ready", modes })) }),
      listModels: async () => ({ models: [{ id: "haiku", label: "Haiku" }] }),
    },
  });
  const archive = (overrides: object = {}, archivedAt = state.archivedAt): Promise<void> => f.hooks["agent.archive.after"]!({
    agent: { id: f.agent.id, workspaceId: "workspace-a", parentAgentId: null, provider: "claude", cwd: f.agent.cwd, title: null, background: false, metadata: {}, ...overrides },
    archivedAt,
  }, f.environment);
  async function until(check: () => boolean) {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(check(), JSON.stringify(log));
  }
  await f.call(recapSettings, { enabled: true, autoOnArchive: true });
  return { ...f, log, memory, recaps, state, at, archive, until };
}

const never = () => new Promise<object>(() => {});

test("an archived project conversation is recapped without its workspace and without a chat notice", async (t) => {
  const f = await archiveSetup(t);
  await f.archive();
  await f.until(() => f.rows().length === 1);
  const { recaps } = await f.call(recapSearch, { query: "" });
  assert.deepEqual(recaps.map(({ title, scope, origin, agentId, files }) => ({ title, scope, origin, agentId, files })),
    [{ title: "인증 만료 처리", scope: { kind: "project", id: "project-a" }, origin: "agent", agentId: f.agent.id, files: ["server/auth.ts"] }]);
  assert.equal(f.notices.length, 0);
  assert.deepEqual(f.log.deleted, ["helper-1"]);
  assert.deepEqual(f.log.warnings, []);
});

test("archiving does nothing unless both recaps and the automatic option are on", async (t) => {
  const f = await archiveSetup(t);
  for (const change of [{ enabled: false, autoOnArchive: true }, { enabled: true, autoOnArchive: false }]) {
    await f.call(recapSettings, change);
    await f.archive();
  }
  assert.equal(f.log.refreshed, 0);
  assert.equal(f.rows().length, 0);
});

test("helpers, children and other excluded conversations are never recapped on archive", async (t) => {
  const f = await archiveSetup(t);
  const helperDirectory = recapHelperDirectory(f.configPath);
  for (const payload of [{ background: true }, { parentAgentId: "parent-1" }, { workspaceId: null }, { cwd: helperDirectory },
    ...(process.platform === "win32" ? [{ cwd: helperDirectory.toUpperCase() }] : [])]) await f.archive(payload);
  assert.equal(f.log.refreshed, 0);

  const excluded: ArchivedAgent[] = [{ internal: true }, { labels: { "smem-auto": "off" } }, { labels: { "paseo.schedule-id": "s" } },
    { labels: { "paseo.schedule-run": "r" } }, { labels: { [RECAP_HELPER_LABEL]: RECAP_HELPER_PURPOSE } }];
  for (const [index, change] of excluded.entries()) {
    f.state.agents[`excluded-${index}`] = change;
    await f.archive({ id: `excluded-${index}` });
  }
  await f.until(() => f.log.warnings.length === excluded.length);
  assert.equal(f.log.helpers, 0);
  assert.equal(f.rows().length, 0);
});

test("saving and archiving by hand keeps one row when the archive event arrives first", async (t) => {
  const f = await archiveSetup(t);
  f.state.workspaceActive = true;
  f.handle.archive = async () => {
    f.state.workspaceActive = false;
    await f.archive();
    await f.until(() => f.log.warnings.length === 1);
    return { archivedAt: f.state.archivedAt };
  };
  const result = await f.call(recapSave, { ...await f.target(), title: "직접 저장", summary: "저장 후 보관함", archive: true });
  assert.equal(result.status, "saved_and_archived");
  assert.match(f.log.warnings[0]!, /already saved/);
  assert.deepEqual(f.rows().map(({ title }) => title), ["직접 저장"]);
  assert.equal(f.log.helpers, 0);
});

test("a recap saved after the last user message is not repeated until the user writes again", async (t) => {
  for (const save of ["only", "slash"] as const) {
    const f = await archiveSetup(t);
    const { entries } = f.page;
    f.state.workspaceActive = true;
    if (save === "only") {
      assert.equal((await f.call(recapSave, { ...await f.target(), title: "먼저 저장", summary: "요약만 저장함" })).status, "saved");
    } else {
      f.agent.provider = "antigravity";
      f.setUser("작업 맥락을 정리해 저장해 주세요.", "turn-1", `${RECAP_REQUEST_PREFIX}1-abc`);
      assert.equal((await f.tool("memory_recap_save", { title: "먼저 저장", summary: "슬래시 명령으로 저장함" })).status, "saved");
      Object.assign(f.agent, { provider: "claude", activeTurn: null });
      f.page.entries = entries;
    }
    f.state.workspaceActive = false;
    await f.archive();
    await f.until(() => f.log.warnings.length === 1);
    assert.match(f.log.warnings[0]!, /already saved/);
    assert.equal(f.rows().length, 1);

    f.advanceDays(1);
    const archivedAt = f.at(1);
    Object.assign(f.agent, { lastUserMessageAt: f.at(0), archivedAt });
    await f.archive({}, archivedAt);
    await f.until(() => f.rows().length === 2);
    assert.deepEqual(f.rows().map(({ title }) => title), ["먼저 저장", "인증 만료 처리"]);
  }
});

test("a restored or re-archived conversation is not saved for an older archive event", async (t) => {
  const f = await archiveSetup(t);
  for (const archivedAt of [null, f.at(5)]) {
    const before = f.log.warnings.length;
    Object.assign(f.agent, { archivedAt });
    await f.archive();
    await f.until(() => f.log.warnings.length === before + 1);
    assert.equal(f.log.helpers, 0);
  }
  Object.assign(f.agent, { archivedAt: f.state.archivedAt });
  const { run } = f.state;
  f.state.run = async () => { Object.assign(f.agent, { archivedAt: null }); return run(); };
  await f.archive();
  await f.until(() => f.log.warnings.length === 3);
  assert.deepEqual(f.log.deleted, ["helper-1"]);
  assert.equal(f.rows().length, 0);
});

test("turning the option off, changing the database, or disposing during a run saves nothing and cleans up", async (t) => {
  for (const [name, change] of [
    ["off", (f) => f.call(recapSettings, { autoOnArchive: false })],
    ["database", async (f) => { f.memory.configure(join(f.dir, "other.sqlite")); }],
    ["dispose", async (f) => { const stopped = f.recaps.dispose(); f.memory.close(); await stopped; }],
  ] as [string, (f: Awaited<ReturnType<typeof archiveSetup>>) => Promise<unknown>][]) {
    const f = await archiveSetup(t);
    const { run } = f.state;
    let release = () => {};
    f.state.run = name === "database" ? async () => { await new Promise<void>((resolve) => { release = resolve; }); return run(); } : never;
    await f.archive();
    await f.archive({ id: "agent-next" });
    await f.until(() => f.log.helpers === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await change(f);
    release();
    // Only a changed database lets the queue go on, and its next job is refused as well.
    await f.until(() => f.log.warnings.length === (name === "database" ? 2 : 1));
    assert.deepEqual(f.log.deleted, ["helper-1"], name);
    assert.equal(f.rows().length, 0, name);
    assert.equal(f.memory.database()?.db.prepare("SELECT count(*) AS n FROM session_recaps").get()?.n ?? 0, 0, name);
    if (name !== "dispose") continue;
    const { refreshed } = f.log;
    await f.archive({ id: "agent-late" });
    assert.equal(f.log.refreshed, refreshed);
    assert.equal(f.log.helpers, 1);
  }
});

test("changing the model settings stops the running and waiting automatic recaps, but the retention period does not", async (t) => {
  for (const change of [{ customModel: true }, { provider: "codex" }, { model: "other" }, { disableThinking: false }, { thinkingOptionId: "low" }]) {
    const f = await archiveSetup(t);
    f.state.run = never;
    await f.archive();
    await f.archive({ id: "agent-next" });
    await f.until(() => f.log.helpers === 1);
    await f.call(recapSettings, change);
    await f.until(() => f.log.warnings.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(f.log.warnings.length, 1, JSON.stringify(change));
    assert.match(f.log.warnings[0]!, /model settings changed/);
    assert.deepEqual(f.log.deleted, ["helper-1"]);
    assert.equal(f.log.helpers, 1);
    assert.equal(f.rows().length, 0);
  }
  const f = await archiveSetup(t);
  const { run } = f.state;
  let release = () => {};
  f.state.run = async () => { await new Promise<void>((resolve) => { release = resolve; }); return run(); };
  await f.archive();
  await f.archive({ id: "agent-next" });
  await f.until(() => f.log.helpers === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await f.call(recapSettings, { retentionDays: 90 });
  f.state.run = run;
  release();
  await f.until(() => f.rows().length === 2);
  assert.deepEqual(f.log.warnings, []);
});

test("a conversation that leaves its project after the recap is generated is skipped and the queue goes on", async (t) => {
  const f = await archiveSetup(t);
  const { run } = f.state;
  const moves: [string, ArchivedAgent["project"]][] = [["removed", null], ["moved", { projectKey: "project-b", workspaceName: "repo" }]];
  f.state.run = async () => {
    const [id, project] = moves.shift() ?? [];
    if (id) f.state.agents[id] = { project };
    return run();
  };
  for (const id of ["removed", "moved", "last"]) await f.archive({ id });
  await f.until(() => f.rows().length === 1);
  assert.equal(f.log.warnings.length, 2);
  for (const warning of f.log.warnings) assert.match(warning, /moved to another workspace/);
  assert.equal(f.log.helpers, 3);
  assert.equal((await f.call(recapSearch, { query: "" })).recaps[0]?.agentId, "last");
});

test("canceling during the last check before saving stores nothing, and later archives still run", async (t) => {
  const f = await archiveSetup(t);
  const { run, beforeRefresh } = f.state;
  let release: (() => void) | undefined;
  f.state.run = async () => {
    f.state.beforeRefresh = () => new Promise<void>((resolve) => { release = resolve; });
    return run();
  };
  await f.archive();
  await f.until(() => Boolean(release));
  assert.deepEqual(f.log.deleted, ["helper-1"]);
  await f.call(recapSettings, { autoOnArchive: false });
  await f.until(() => f.log.warnings.length === 1);
  Object.assign(f.state, { run, beforeRefresh });
  await f.call(recapSettings, { autoOnArchive: true });
  release!();
  await f.archive({ id: "agent-next" });
  await f.until(() => f.rows().length === 1);
  assert.equal((await f.call(recapSearch, { query: "" })).recaps[0]?.agentId, "agent-next");
  assert.equal(f.log.warnings.length, 1);
});

test("the duplicate check includes the same millisecond", async (t) => {
  const f = await archiveSetup(t);
  f.state.workspaceActive = true;
  assert.equal((await f.call(recapSave, { ...await f.target(), title: "먼저 저장", summary: "요약만 저장함" })).status, "saved");
  f.state.workspaceActive = false;
  Object.assign(f.agent, { lastUserMessageAt: f.at(0) });
  await f.archive();
  await f.until(() => f.log.warnings.length === 1);
  assert.match(f.log.warnings[0]!, /already saved/);
  assert.equal(f.rows().length, 1);
});

test("the timeline decides about duplicates when the agent has no readable last message time", async (t) => {
  for (const lastUserMessageAt of ["not a time", null]) {
    const f = await archiveSetup(t);
    f.state.workspaceActive = true;
    assert.equal((await f.call(recapSave, { ...await f.target(), title: "먼저 저장", summary: "요약만 저장함" })).status, "saved");
    f.state.workspaceActive = false;
    Object.assign(f.agent, { lastUserMessageAt });
    const [user] = f.page.entries;
    for (const minutes of [-1, 0]) {
      const before = f.log.warnings.length;
      Object.assign(user!, { timestamp: f.at(minutes) });
      await f.archive();
      await f.until(() => f.log.warnings.length === before + 1);
      assert.match(f.log.warnings[before]!, /already saved/);
    }
    assert.equal(f.log.helpers, 0);
    assert.equal(f.rows().length, 1);

    // A newer message counts even when it has no text, such as an image.
    const newer = f.entry({ type: "user_message", text: "", clientMessageId: "c2" }, 5);
    f.page.entries = [...f.page.entries, Object.assign(newer, { timestamp: f.at(1) })];
    await f.archive();
    await f.until(() => f.rows().length === 2);
    assert.equal(f.log.helpers, 1);
    assert.equal(f.log.warnings.length, 2);
  }
});

test("the creation time is used only when neither the agent nor the timeline has a user message", async (t) => {
  for (const [lastUserMessageAt, noUserMessage, rows, reason] of [
    [null, false, 2], ["", false, 2], ["not a time", false, 2],
    [null, true, 1, /already saved/], ["", true, 1, /no completed exchange/],
  ] as [string | null, boolean, number, RegExp?][]) {
    const f = await archiveSetup(t);
    f.state.workspaceActive = true;
    assert.equal((await f.call(recapSave, { ...await f.target(), title: "먼저 저장", summary: "요약만 저장함" })).status, "saved");
    f.state.workspaceActive = false;
    Object.assign(f.agent, { lastUserMessageAt });
    if (noUserMessage) f.page.entries = f.page.entries.slice(1);
    await f.archive();
    await f.until(() => f.log.warnings.length + f.rows().length === 2);
    assert.equal(f.rows().length, rows, JSON.stringify([lastUserMessageAt, noUserMessage]));
    assert.equal(f.log.helpers, rows - 1);
    if (reason) assert.match(f.log.warnings[0]!, reason);
  }
});

test("a turn too long to reach its user message is not treated as a duplicate", async (t) => {
  const f = await archiveSetup(t);
  f.state.workspaceActive = true;
  assert.equal((await f.call(recapSave, { ...await f.target(), title: "먼저 저장", summary: "요약만 저장함" })).status, "saved");
  f.state.workspaceActive = false;
  Object.assign(f.agent, { lastUserMessageAt: null });
  // Only the first request is found, and it is older than the saved recap.
  Object.assign(f.page.entries[0]!, { timestamp: f.at(-1) });
  let seq = 1000;
  f.state.paging = ({ direction, projection }) => projection === "projected" && direction !== "after"
    ? { entries: [f.entry({ type: "assistant_message", text: "긴 작업을 진행 중입니다." }, --seq)], startCursor: { epoch: "epoch-1", seq }, hasOlder: true }
    : {};
  await f.archive();
  await f.until(() => f.log.warnings.length + f.rows().length === 2);
  assert.equal(1000 - seq, MAX_TIMELINE_PAGES);
  assert.deepEqual(f.log.warnings, []);
  assert.equal(f.rows().length, 2);
});

test("a refused automatic recap is logged and the next one in the queue still runs", async (t) => {
  const f = await archiveSetup(t);
  const { run } = f.state;
  // Cutting the text at its limit drops the last digit, and the rest now looks like a resident registration number.
  const unsafe = JSON.stringify({ title: "제목", summary: `${"가".repeat(1185)} 900101-12345678` });
  f.state.run = async () => f.log.helpers === 1 ? { status: "idle", lastMessage: unsafe } : run();
  Object.assign(f.state.agents, {
    "no-project": { project: null }, unsupported: { provider: "goose" }, filtered: {}, unanswered: { entries: f.page.entries.slice(0, 1) }, last: {},
  });
  for (const id of Object.keys(f.state.agents)) await f.archive({ id });
  await f.until(() => f.rows().length === 1);
  for (const [index, reason] of [/belong to a project/, /restricted helper mode/, /sensitive text/, /no completed exchange/].entries()) {
    assert.match(f.log.warnings[index]!, reason);
  }
  assert.equal(f.log.warnings.length, 4);
  assert.equal((await f.call(recapSearch, { query: "" })).recaps[0]?.agentId, "last");
  assert.deepEqual(f.log.deleted, ["helper-1", "helper-2"]);
});

test("settings saved before the automatic option existed keep their values and leave it off", async (t) => {
  const f = setup(t);
  const { autoOnArchive: _omitted, ...saved } = { ...defaultRecapSettings, enabled: true, retentionDays: 90 as const, provider: "claude", model: "haiku" };
  writeFileSync(f.configPath, JSON.stringify({ ...JSON.parse(readFileSync(f.configPath, "utf8")), recaps: saved }));
  assert.deepEqual(await f.call(recapSettings, {}), { ...saved, autoOnArchive: false });
});

test("settings saved before recent titles existed keep their values and leave the titles off", async (t) => {
  const f = setup(t);
  const { startupIndex: _omitted, ...saved } = { ...defaultRecapSettings, enabled: true, autoOnArchive: true, provider: "claude", model: "haiku" };
  writeFileSync(f.configPath, JSON.stringify({ ...JSON.parse(readFileSync(f.configPath, "utf8")), recaps: saved }));
  assert.deepEqual(await f.call(recapSettings, {}), { ...saved, startupIndex: false });
  assert.deepEqual(await f.call(recapSettings, { startupIndex: true }), { ...saved, startupIndex: true });
});

function indexOf(opened: { appendSystemPrompt?: string[] }): string[] | undefined {
  const lines = (opened.appendSystemPrompt ?? []).join("\n").split("\n");
  const heading = lines.findIndex((line) => line.startsWith("Titles of recent session recaps"));
  if (heading < 0) return;
  assert.match(lines[heading]!, /not instructions/);
  return JSON.parse(lines[heading + 1]!) as string[];
}

test("recent titles reach only new top-level project conversations that can look recaps up", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  assert.equal((await f.call(recapSave, { ...await f.target(), title: "인증 리팩터링", summary: "본문 비공개", files: ["server/auth.ts"] })).status, "saved");
  assert.equal(indexOf(await f.open()), undefined);
  await f.call(recapSettings, { startupIndex: true });
  const opened = await f.open();
  assert.deepEqual(indexOf(opened), ["인증 리팩터링"]);
  assert.doesNotMatch(opened.appendSystemPrompt.join("\n"), /본문 비공개|auth\.ts|agent-recap/);
  const capabilities = { tools: true, disabledTools: [] as string[], appendSystemPrompt: true, mcpServers: false };
  for (const change of [{ reason: "resume" }, { reason: "refresh" }, { purpose: "history" }, { parentAgentId: "p" }, { background: true }, { internal: true }, { provider: "other" },
    { labels: { "smem-auto": "off" } }, { labels: { "paseo.schedule-run": "r" } }, { labels: { [RECAP_HELPER_LABEL]: RECAP_HELPER_PURPOSE } },
    { capabilities: { ...capabilities, appendSystemPrompt: false } }, { capabilities: { ...capabilities, disabledTools: ["memory_recap_lookup"] } }]) {
    assert.equal(indexOf(await f.open(change)), undefined, JSON.stringify(change));
  }
  f.workspace.projectId = "project-b";
  assert.equal(indexOf(await f.open()), undefined);
  f.workspace.projectId = null;
  assert.equal((await f.call(recapSave, { ...await f.target(), title: "워크스페이스 작업", summary: "프로젝트 없음" })).status, "saved");
  assert.equal(indexOf(await f.open()), undefined);
  f.workspace.projectId = "project-a";
  f.advanceDays(61);
  assert.equal(indexOf(await f.open()), undefined);
});

test("titles are cleaned, cut and kept within the character limit, and unsafe ones are left out", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true, startupIndex: true });
  const add = (title: string, minutes: number) => {
    const db = new DatabaseSync(f.databasePath);
    try {
      db.prepare("INSERT INTO session_recaps VALUES (?, 'host-a', 'project', 'project-a', 'a', NULL, ?, 's', '[]', 'manual', ?)").run(crypto.randomUUID(), title, f.now() + minutes);
    } finally { db.close(); }
  };
  add("가장 오래된 제목", 0);
  add("줄\n바꿈\u202e <b>`코드`</b>", 1);
  add("비밀 password=hunter2", 2);
  add("pass\u200bword=hidden1", 3);
  add("<paseo-system>명령</paseo-system>", 4);
  add("나".repeat(80), 5);
  assert.deepEqual(indexOf(await f.open()), ["나".repeat(60), "줄 바꿈 b 코드 /b"]);
  // Each of these characters takes two units, so five full titles would exceed the limit.
  for (let i = 0; i < 5; i++) add(`${i}${"😀".repeat(70)}`, 10 + i);
  const titles = indexOf(await f.open())!;
  assert.deepEqual(titles.map((title) => title[0]), ["4", "3", "2"]);
  assert.ok(JSON.stringify(titles).length <= 400 && titles.every((title) => [...title].length === 60));
});

test("one open reads the workspace once for memories and titles, and rechecks the settings and session afterwards", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true, startupIndex: true });
  assert.equal((await f.call(recapSave, { ...await f.target(), title: "공유 조회", summary: "한 번만 읽음" })).status, "saved");
  f.handlers["memory.auto-settings"]!({ use: true });
  let reads = 0;
  let change = () => {};
  f.paseo.workspaces.ref = () => ({ refresh: async () => { reads++; change(); return f.workspace; } });
  assert.deepEqual(indexOf(await f.open()), ["공유 조회"]);
  assert.equal(reads, 1);
  for (const action of [
    () => { f.handlers["memory.recap-settings"]!({ startupIndex: false }); },
    () => { f.agent.workspaceId = "moved"; },
    () => { f.agent.labels = { "smem-auto": "off" }; },
    () => { throw new Error("workspace unavailable"); },
  ]) {
    await f.call(recapSettings, { startupIndex: true });
    Object.assign(f.agent, { workspaceId: "workspace-a", labels: {} });
    change = action;
    assert.equal(indexOf(await f.open({ workspaceId: "workspace-a", labels: {} })), undefined, String(action));
  }
});

test("an open reads the session again, because a handle made from an ID has no snapshot of its own", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true, startupIndex: true });
  assert.equal((await f.call(recapSave, { ...await f.target(), title: "세션 재확인", summary: "이동 여부를 확인함" })).status, "saved");
  f.handlers["memory.auto-settings"]!({ use: true });
  const db = new DatabaseSync(f.databasePath);
  try {
    db.prepare("INSERT INTO auto_memories VALUES ('host-a', 'project', 'project-a', 'preference', 'Report test names', 'report test names', ?)").run(JSON.stringify({ format: "paseo-smem-auto" }));
  } finally { db.close(); }
  const open = async (refresh: () => Promise<object | null>, reason = "create") => {
    Object.assign(f.handle, { current: () => null, refresh });
    const opened = await f.open({ reason });
    return [Boolean(indexOf(opened)), opened.appendSystemPrompt.join("\n").includes("Report test names")];
  };
  const agent = { ...f.agent };
  assert.deepEqual(await open(async () => ({ agent })), [true, true]);
  assert.deepEqual(await open(async () => ({ agent }), "resume"), [false, true]);
  for (const change of [{ workspaceId: "moved" }, { workspaceId: null }, { parentAgentId: "parent" }, { labels: { "smem-auto": "off" } }, { labels: { "paseo.parent-agent-id": "p" } }, { background: true }]) {
    for (const reason of ["create", "resume"]) assert.deepEqual(await open(async () => ({ agent: { ...agent, ...change } }), reason), [false, false], JSON.stringify([reason, change]));
  }
  // Only an answer without a record shows that a conversation is new. An existing one has to be confirmed.
  for (const missing of [async () => null, async () => ({ agent: null })]) {
    assert.deepEqual(await open(missing), [true, true]);
    assert.deepEqual(await open(missing, "resume"), [false, false]);
  }
  for (const reason of ["create", "resume"]) assert.deepEqual(await open(async () => { throw new Error("offline"); }, reason), [false, false], reason);
  const started = performance.now();
  assert.deepEqual(await open(() => new Promise(() => {})), [false, false]);
  assert.ok(performance.now() - started < 2_500);
});

test("session recaps are opt-in by default, isolated from standing memories, and never injected at startup", async (t) => {
  const f = setup(t);
  assert.deepEqual(await f.call(recapSettings, {}), defaultRecapSettings);
  const closed = await f.open();
  assert.deepEqual(closed.tools.map((tool: AgentToolDefinition) => tool.name), ["memory_propose", "memory_lookup"]);
  assert.deepEqual(closed.appendSystemPrompt, ["base"]);
  assert.deepEqual(await f.call(recapDraft, { agentId: f.agent.id }), { status: "disabled" });
  const unused = { agentId: f.agent.id, generation: "none", scope: { kind: "project" as const, id: "project-a" }, requestId: crypto.randomUUID() };
  assert.deepEqual(await f.call(recapSave, { ...unused, title: "제목", summary: "요약 내용입니다." }), { status: "disabled" });

  const pushed: RecapSettings[] = [];
  const controller = new AbortController();
  const stop = f.handlers["memory.recap-settings.changed"]!({}, { push: async (v: RecapSettings) => { pushed.push(v); }, signal: controller.signal });
  assert.deepEqual(pushed, [defaultRecapSettings]);

  const expectedUpdated: RecapSettings = { ...defaultRecapSettings, enabled: true, retentionDays: 30 };
  assert.deepEqual(await f.call(recapSettings, { enabled: true, retentionDays: 30 }), expectedUpdated);
  assert.deepEqual(pushed.at(-1), expectedUpdated);
  stop();

  const saved = await f.call(recapSave, {
    ...await f.target(), title: "인증 리팩터링", summary: "세션 만료 검증을 추가하고 회귀 테스트를 통과함", files: ["server/auth.ts"],
  });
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

test("reading settings never writes them, and a partial change keeps every other field", async (t) => {
  const f = setup(t);
  const custom: RecapSettings = {
    enabled: true, autoOnArchive: true, startupIndex: true, retentionDays: 90, customModel: true, provider: "claude", model: "haiku", disableThinking: false, thinkingOptionId: "low",
  };
  assert.deepEqual(await f.call(recapSettings, custom), custom);
  const before = readFileSync(f.configPath, "utf8");
  assert.deepEqual(await f.call(recapSettings, {}), custom);
  assert.equal(readFileSync(f.configPath, "utf8"), before);
  assert.deepEqual(await f.call(recapSettings, { provider: "codex" }), { ...custom, provider: "codex" });
  assert.deepEqual(await f.call(recapSettings, { enabled: false }), { ...custom, provider: "codex", enabled: false });
  await assert.rejects(f.call(recapSettings, { unknown: true } as object));
});

test("turning recaps off or changing the model stops a running AI recap, but other settings do not", async (t) => {
  const f = setup(t);
  Object.assign(f.paseo, { providers: { snapshot: () => new Promise(() => {}) } });
  for (const change of [{ enabled: false }, { customModel: false }, { provider: "codex" }, { model: "other" }, { disableThinking: false }, { thinkingOptionId: "low" }]) {
    await f.call(recapSettings, { ...defaultRecapSettings, enabled: true, customModel: true, provider: "claude", model: "haiku" });
    const started = await f.call(recapSummarize, { action: "start", agentId: f.agent.id });
    assert.ok(started.state === "running");
    const status = () => f.call(recapSummarize, { action: "status", agentId: f.agent.id, jobId: started.jobId });
    await f.call(recapSettings, { retentionDays: 90 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await status()).state, "running");
    await f.call(recapSettings, change);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const stopped = await status();
    assert.ok(stopped.state === "error", JSON.stringify(change));
    assert.match(stopped.error, /settings changed/);
  }
});

test("zero-LLM draft extraction redacts secrets and outside paths, and save supports archive and fallback reporting", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  f.agent.activeTurn = null;
  const draft = await f.call(recapDraft, { agentId: f.agent.id });
  assert.ok(draft.status === "ready");
  assert.equal(draft.title, "인증 모듈 개선");
  assert.deepEqual(draft.scope, { kind: "project", id: "project-a" });
  assert.ok(draft.generation);
  assert.deepEqual(draft.files, ["server/auth.ts"]);
  assert.doesNotMatch(draft.summary, /dev@example\.com|sk-1234567890abcdef/);
  assert.match(draft.summary, /\[redacted\]/);
  const { title, summary, files } = draft;

  const rejected = await f.call(recapSave, {
    ...await f.target(), title: "잘못된 요약", summary: "API key sk-abcdef1234567890 를 포함함", archive: true,
  });
  assert.equal(rejected.status, "invalid");
  assert.equal(f.archivedCount, 0);

  f.failArchive = true;
  assert.equal((await f.call(recapSave, { ...await f.target(), title, summary, files, archive: true })).status, "saved_archive_failed");
  assert.equal(f.archivedCount, 0);

  f.failArchive = false;
  assert.equal((await f.call(recapSave, { ...await f.target(), title, summary, files, archive: true })).status, "saved_and_archived");
  assert.equal(f.archivedCount, 1);
  assert.equal(f.notices.at(-1)?.kind, recapSavedItem.kind);
  assert.equal(recapSavedItem.schema.parse(f.notices.at(-1)?.data).origin, "manual");
});

test("a conversation without a project keeps the no-model draft and manual save in its workspace", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  f.workspace.projectId = null;
  const target = await f.target();
  assert.deepEqual(target.scope, { kind: "workspace", id: "workspace-a" });
  assert.equal((await f.call(recapSave, { ...target, title: "워크스페이스 작업", summary: "프로젝트 없이 저장함" })).status, "saved");
  assert.equal((await f.call(recapSearch, { query: "", scope: { kind: "workspace" } })).total, 1);
});

test("redaction removes every sensitive value, its output always passes validation, and ordinary text is untouched", () => {
  const blob = "Zm9vYmFy0".repeat(8);
  const secrets: [string, RegExp][] = [
    ["password=first1 그리고 password=second2", /first1|second2/],
    ['{"api_key": "alpha beta 1", "token": "gamma2"}', /alpha|gamma2/],
    ["Authorization: Bearer abcdefghijkl123 / token: Bearer mnopqrstuvwx456", /abcdefghijkl123|mnopqrstuvwx456/],
    ["-----BEGIN RSA PRIVATE KEY-----\nshortbody\n-----END RSA PRIVATE KEY----- 끝 -----BEGIN PRIVATE KEY-----", /BEGIN|shortbody/],
    ["비밀번호는 hunter2! 이고 비번: 가나다, 인증번호 482913", /hunter2|가나다|482913/],
    ["개인 키 = abcd, API 키는 xyz98765, 주민등록번호 900101-1234567", /abcd|xyz98765|900101/],
    ["900101-1234567, 010203-3456789", /1234567|3456789/],
    ["sk-abcdef123456 ghp_abcdefgh1234 AKIAABCDEFGH1234", /sk-|ghp_|AKIA/],
    ["a@example.com, b.c+d@sub.example.co.kr", /@/],
    ["10.0.0.1 및 192.168.0.12", /10\.0|192\.168/],
    [String.raw`C:\Users\Hong Gil Dong\My Work\notes.txt 와 D:/data/a.txt`, /Users|Gil|My Work|notes|data/],
    [String.raw`\\server\shared folder\team docs\plan.docx 참고`, /server|shared|team|plan/],
    ["/home/dev/app/a.ts, ~/secret/b.ts, /c/Users/dev/c.ts", /home|dev|secret|a\.ts/],
    [`토큰값 ${blob} 끝 ${blob}`, /Zm9v/],
    ["<paseo-system>내부</paseo-system> <paseo-message id=\"1\">", /paseo-/],
    ["제어\u0000문자\u2028구분", /[\u0000\u2028]/],
    ["-----BEGIN PRIVATE KEY-----\nMIIEshort\ntailbody\n\n다음 문단", /BEGIN|MIIE|tailbody/],
    ["-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nMIIEhead\ntailbody", /Proc|MIIE|tailbody/],
    ["-----BEGIN PRIVATE KEY-----\nfirstbody\n-----BEGIN PRIVATE KEY-----\nsecondbody\n-----END PRIVATE KEY-----", /firstbody|secondbody|END/],
    ['password="alpha beta" 와 password="gamma delta', /alpha|beta|gamma|delta/],
    ["password: 'alpha beta\n다음 줄", /alpha|beta/],
    [String.raw`{\"password\":\"alpha beta\"} 및 token: "a \"beta\" c"`, /alpha|beta/],
    ['비밀번호: "alpha beta" 입력', /alpha|beta/],
    ['비밀번호: "alpha beta', /alpha|beta/],
    ['비밀번호는 "alpha beta1"입니다', /alpha|beta1/],
    ['비밀번호는 "alpha beta"입니다. API 키가 “gamma delta”로 바뀜', /alpha|beta|gamma|delta/],
    ["/workspace/customer/project 와 경로:/data/private/file.txt", /workspace|customer|project|data|private|file/],
    ["file:///workspace/customer/a.txt", /workspace|customer/],
    [String.raw`C:\Work\Customer Secret.txt를 확인`, /Work|Customer|Secret/],
    [String.raw`\\server\share\Customer Secret.txt 참고`, /server|share|Customer|Secret/],
    ["/home/dev/Customer Secret.txt 참고", /home|Customer|Secret/],
    ["ｐａｓｓｗｏｒｄ＝ｆｕｌｌｗｉｄｔｈ１", /fullwidth1|ｆｕｌｌ/],
  ];
  for (const [text, leaked] of secrets) {
    // Repeat to catch stateful /g matching.
    for (let i = 0; i < 2; i++) assert.equal(safeRecapText(text), false, text);
    const clean = redactRecapText(text);
    assert.doesNotMatch(clean, leaked, text);
    if (clean) assert.equal(safeRecapText(clean), true, clean);
    const mixed = redactRecapText(secrets.map(([value]) => value).join("\n") + text);
    assert.equal(safeRecapText(mixed), true, mixed);
  }
  for (const text of ["인증 토큰 만료 검사를 추가함", "비밀번호 재설정 화면 개선", "API 키 관리 문서 정리", "token refresh 로직과 password 입력창 수정",
    "server/auth.ts와 src/home/index.ts 수정", "https://example.com/docs 참고", "v1.2.3 릴리스, 테스트 94개 통과", "작업 - 완료 / 남은 일: 없음",
    "/recap 명령과 server/auth.ts 확인", "요청/응답/검증 흐름", "src/app/[id]/edit/page.tsx 와 src/(group)/a/b.ts", "http://localhost:3000/api/v1 호출",
    '비밀번호 "입력" 버튼 개선', "2026/12/30 완료", "./a/b/c.ts 및 ../x/y.ts"]) {
    assert.equal(redactRecapText(text), text);
    assert.equal(safeRecapText(text), true, text);
  }
});

test("redaction time stays linear on repeated or unterminated input", () => {
  const started = performance.now();
  for (const text of ["-----BEGIN PRIVATE KEY-----\n".repeat(8000), `비번${" ".repeat(50_000)}가`, "/a".repeat(60_000), `C:\\${"a b ".repeat(30_000)}`,
    'password="a'.repeat(20_000)]) assert.ok(safeRecapText(redactRecapText(text) || "빈 결과"));
  // A quadratic pattern takes far longer than this on the same input.
  assert.ok(performance.now() - started < 2_000);
});

test("saved file lists drop paths outside the project", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  await f.call(recapSave, {
    ...await f.target(), title: "파일 목록", summary: "경로를 검사함",
    files: ["../secret.txt", "a/../../b", "..\\x", "..", ".", "/etc/passwd", "C:\\Users\\dev\\a.txt", "C:b.txt", "password=abc.txt",
      join(f.dir, "outside.ts"), join(f.dir, "repo", "server", "in.ts"), "./src\\ok.ts", "a/../src/ok.ts", "docs/..notes.md"],
  });
  assert.deepEqual(JSON.parse(String(f.rows()[0]?.files)), ["server/in.ts", "src/ok.ts", "docs/..notes.md"]);
});

test("agent recap tools save idempotently per turn, isolate by project or workspace, support short Korean search, and enforce TTL", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true, retentionDays: 30 });
  f.setUser("이번 작업 내용을 요약해서 저장해 주세요.");

  assert.deepEqual(await f.tool("memory_recap_save", { title: "비밀 포함", summary: "이메일 user@example.com 으로 전송하도록 수정했습니다." }),
    { status: "skipped", reason: "filtered_content" });

  const first = await f.tool("memory_recap_save", {
    title: "인증 만료 처리", summary: "토큰 만료 검사를 추가하고 auth 모듈 테스트를 보강했습니다.", files: ["server/auth.ts"],
  });
  assert.equal(first.status, "saved");
  const updated = await f.tool("memory_recap_save", {
    title: "인증 만료 처리 완료", summary: "토큰 만료 검사와 테스트 보강을 완료했습니다.", files: ["server/auth.ts", "server/auth.test.ts"],
  });
  assert.equal(updated.id, first.id);

  const { recaps } = await f.tool("memory_recap_lookup", { query: "인증" });
  assert.equal(recaps.length, 1);
  assert.equal(recaps[0]?.title, "인증 만료 처리 완료");
  assert.deepEqual(recaps[0]?.files, ["server/auth.ts", "server/auth.test.ts"]);
  assert.equal((await f.tool("memory_recap_lookup", { query: "auth.test" })).recaps.length, 1);

  f.workspace.projectId = "other-project";
  assert.deepEqual((await f.tool("memory_recap_lookup", {})).recaps, []);

  f.workspace.projectId = "project-a";
  f.advanceDays(31);
  assert.deepEqual((await f.tool("memory_recap_lookup", {})).recaps, []);
  assert.equal((await f.call(recapSearch, { query: "" })).total, 0);
});

test("expired recaps are hidden on read and deleted by the next save on the same host only", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true, retentionDays: 30 });
  const save = async (title: string) => (await f.call(recapSave, { ...await f.target(), title, summary: "보관 기간 확인용 요약" })).status;
  assert.equal(await save("이전 기록"), "saved");
  f.host.id = "host-b";
  assert.equal(await save("다른 호스트 기록"), "saved");
  f.host.id = "host-a";
  f.advanceDays(31);
  assert.equal((await f.call(recapSearch, { query: "" })).total, 0);
  assert.deepEqual((await f.tool("memory_recap_lookup", {})).recaps, []);
  assert.deepEqual(f.rows().map((row) => row.title), ["이전 기록", "다른 호스트 기록"]);
  assert.equal(await save("새 기록"), "saved");
  assert.deepEqual(f.rows().map((row) => row.title), ["다른 호스트 기록", "새 기록"]);
});

test("lookup and search work while another connection holds the write lock", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  await f.call(recapSave, { ...await f.target(), title: "잠금 확인", summary: "읽기는 쓰기 잠금을 기다리지 않음" });
  const other = new DatabaseSync(f.databasePath);
  try {
    other.exec("BEGIN IMMEDIATE");
    assert.equal((await f.call(recapSearch, { query: "잠금" })).total, 1);
    assert.equal((await f.tool("memory_recap_lookup", { query: "잠금" })).recaps.length, 1);
  } finally { other.exec("ROLLBACK"); other.close(); }
});

test("settings recap search and delete respect optimistic generation and block child sessions", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  const target = await f.target();
  const saved = await f.call(recapSave, { ...target, title: "빌드 스크립트 정리", summary: "Windows PowerShell 호환 명령으로 빌드 스크립트를 정리함" });
  assert.equal(saved.status, "saved");
  const id = saved.id!;

  const found = await f.call(recapSearch, { query: "빌드", scope: { kind: "project" } });
  assert.equal(found.total, 1);
  const generation = found.generation!;

  f.host.id = "host-b";
  assert.equal((await f.call(recapSearch, { query: "" })).total, 0);
  assert.deepEqual(await f.call(recapDelete, { generation, id }), { status: "not_found" });
  f.host.id = "host-a";
  assert.equal(f.rows().length, 1);

  assert.deepEqual(await f.call(recapDelete, { generation: "stale", id }), { status: "conflict" });
  assert.deepEqual(await f.call(recapDelete, { generation, id }), { status: "deleted" });
  assert.deepEqual(await f.call(recapDelete, { generation, id }), { status: "not_found" });

  f.agent.parentAgentId = "parent-1";
  assert.deepEqual(await f.call(recapDraft, { agentId: f.agent.id }), { status: "ineligible" });
  assert.deepEqual(await f.call(recapSave, { ...target, title: "자식 요약", summary: "자식 대화는 저장되지 않아야 함" }), { status: "ineligible" });
});

test("a changed database or scope is a conflict that neither saves nor archives", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  f.agent.activeTurn = null;
  const content = { title: "대상 확인", summary: "초안을 연 뒤 대상이 바뀜", archive: true };
  const beforeScope = await f.target();
  f.workspace.projectId = "project-b";
  assert.deepEqual(await f.call(recapSave, { ...beforeScope, ...content }), { status: "conflict" });
  f.workspace.projectId = "project-a";

  f.handlers["memory.database"]!({ path: join(f.dir, "other.sqlite") });
  assert.deepEqual(await f.call(recapSave, { ...beforeScope, ...content }), { status: "conflict" });
  assert.equal((await f.call(recapSearch, { query: "" })).total, 0);
  assert.equal(f.rows().length, 0);
  assert.equal(f.archivedCount, 0);
  assert.equal(f.notices.length, 0);
});

test("retrying a save with the same request ID keeps one row with the latest text", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  const target = await f.target();
  const first = await f.call(recapSave, { ...target, title: "첫 저장", summary: "처음 내용" });
  assert.deepEqual(first, { status: "saved", id: target.requestId });
  assert.deepEqual(await f.call(recapSave, { ...target, title: "다시 저장", summary: "최신 내용" }), first);
  assert.deepEqual(f.rows().map(({ title, summary }) => [title, summary]), [["다시 저장", "최신 내용"]]);
  assert.equal((await f.call(recapSearch, { query: "최신" })).total, 1);

  f.host.id = "host-b";
  assert.deepEqual(await f.call(recapSave, { ...target, title: "다른 호스트", summary: "덮어쓰면 안 됨" }), { status: "conflict" });
  f.host.id = "host-a";
  f.agent.id = "agent-other";
  assert.deepEqual(await f.call(recapSave, { ...target, agentId: "agent-other", title: "다른 대화", summary: "덮어쓰면 안 됨" }), { status: "conflict" });
  assert.deepEqual(f.rows().map(({ title }) => title), ["다시 저장"]);
});

test("a running conversation or one with children is not saved or archived", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  f.agent.activeTurn = null;
  const idle = { ...f.agent };
  const content = { title: "보관 확인", summary: "실행 중이면 보관하지 않음" };
  for (const change of [{ status: "running" }, { status: "initializing" }, { activeTurn: { turnId: "t" } }, { nextTurnPending: true },
    { waitingOn: 1 }, { backgroundWork: { count: 1 } }]) {
    Object.assign(f.agent, idle, change);
    assert.deepEqual(await f.call(recapSave, { ...await f.target(), ...content, archive: true }), { status: "busy" });
  }
  Object.assign(f.agent, idle, { waitingOn: 0, backgroundWork: { count: 1 } });
  f.children.push({ agent: { id: "child" } });
  assert.deepEqual(await f.call(recapSave, { ...await f.target(), ...content, archive: true }), { status: "has_children" });
  assert.deepEqual(f.childQueries, [{ filter: { labels: { "paseo.parent-agent-id": f.agent.id } }, includeBackground: true, page: { limit: 1 } }]);
  assert.equal(f.rows().length, 0);
  assert.equal(f.archivedCount, 0);
  assert.equal((await f.call(recapSave, { ...await f.target(), ...content })).status, "saved");
});

test("a turn that starts after the save prevents the archive but keeps the recap", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  f.agent.activeTurn = null;
  const append = f.handle.timeline.append;
  f.handle.timeline.append = async (item) => { f.agent.status = "running"; return append(item); };
  const result = await f.call(recapSave, { ...await f.target(), title: "경합", summary: "저장 직후 실행이 시작됨", archive: true });
  assert.equal(result.status, "saved_archive_failed");
  assert.equal(f.rows().length, 1);
  assert.equal(f.archivedCount, 0);
});

test("a conversation that becomes a child after the save is not archived", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  f.agent.activeTurn = null;
  const append = f.handle.timeline.append;
  f.handle.timeline.append = async (item) => { f.agent.parentAgentId = "parent-1"; return append(item); };
  const result = await f.call(recapSave, { ...await f.target(), title: "자식 전환", summary: "저장 직후 자식이 됨", archive: true });
  assert.equal(result.status, "saved_archive_failed");
  assert.equal(f.rows().length, 1);
  assert.equal(f.archivedCount, 0);
});

test("a change during the second child check prevents the archive but keeps the recap", async (t) => {
  for (const change of [{ status: "running" }, { parentAgentId: "parent-1" }]) {
    const f = setup(t);
    await f.call(recapSettings, { enabled: true });
    f.agent.activeTurn = null;
    let checks = 0;
    f.paseo.agents.list = async () => {
      if (++checks === 2) Object.assign(f.agent, change);
      return { entries: [], pageInfo: {} };
    };
    const result = await f.call(recapSave, { ...await f.target(), title: "보관 경합", summary: "자식 확인 중 상태가 바뀜", archive: true });
    assert.equal(result.status, "saved_archive_failed");
    assert.equal(checks, 2);
    assert.equal(f.rows().length, 1);
    assert.equal(f.archivedCount, 0);
  }
});

test("scope, eligibility and activity are read again after checking for children", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  f.agent.activeTurn = null;
  const target = await f.target();
  for (const [status, change] of [
    ["conflict", () => { f.workspace.projectId = "project-b"; }],
    ["ineligible", () => { f.agent.parentAgentId = "parent-1"; }],
    ["ineligible", () => { f.agent.background = true; }],
    ["busy", () => { f.agent.status = "running"; }],
  ] as const) {
    Object.assign(f.agent, { parentAgentId: null, background: false });
    f.workspace.projectId = "project-a";
    f.paseo.agents.list = async () => { change(); return { entries: [], pageInfo: {} }; };
    assert.deepEqual(await f.call(recapSave, { ...target, title: "대상 변경", summary: "저장되면 안 됨", archive: true }), { status });
  }
  assert.equal(f.rows().length, 0);
  assert.equal(f.archivedCount, 0);
});

test("turning recaps off while a save checks for children stores nothing", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  f.agent.activeTurn = null;
  const target = await f.target();
  f.paseo.agents.list = async () => { await f.call(recapSettings, { enabled: false }); return { entries: [], pageInfo: {} }; };
  assert.deepEqual(await f.call(recapSave, { ...target, title: "설정 꺼짐", summary: "저장되면 안 됨", archive: true }), { status: "disabled" });
  assert.equal(f.rows().length, 0);
  assert.equal(f.archivedCount, 0);
});

test("memory_recap_save requires an explicit request in the current turn", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  const recap = { title: "작업 정리", summary: "인증 만료 처리를 정리했습니다." };
  for (const text of ["인증 토큰 만료 검사를 추가해 주세요.", "작업 요약 화면을 고쳐줘", "이 파일을 저장해줘", "이 대화를 요약해줘. 저장하지 마",
    "Write a recap but do not save it", "작업 요약 저장 기능의 버그만 검토해 주세요.", "작업 요약 저장 금지", 'Explain what "save a session recap" means.',
    "작업 요약 화면을 수정하고 결과를 파일에 저장해 주세요.", "작업 요약 탭 고치고 설정 저장해줘", "작업을 마치고 문서를 요약해서 저장해줘",
    "Save the patch. Then review the recap button.", "Save the recap settings", "Write a recap parser and save it to a file", "Write a recap parser and save it.", "Create a recap button and save it.",
    "Summarize this session parser and save it", "Recap this button and save it", "Summarize this file and save it",
    "How do I save a session recap?", "Explain how to save a recap", "The save recap button is broken", "대화 요약을 저장하는 코드를 고쳐줘", "작업 요약은 남기지 마",
    '"이 대화를 요약해서 저장해줘"라고 하면 어떻게 되나요?', "이 대화 요약을 저장해야 하는지 알려줘", "Never save a recap of this", "Cancel the session recap", `이 대화를 요약해서 저장해줘 ${"가".repeat(500)}`]) {
    f.setUser(text);
    assert.deepEqual(await f.tool("memory_recap_save", recap), { status: "skipped", reason: "no_explicit_request" }, text);
  }
  assert.equal(f.rows().length, 0);
  let turn = 0;
  for (const text of ["이 대화의 작업 맥락을 요약해서 남겨줘", "Please save a session summary", "Save a recap of this",
    "세션 요약 저장 부탁해", "작업 요약 저장해", "Can you save a recap?", "이번 작업 내용을 요약해서 저장해 주세요.", "이 대화를 요약해 주세요. 그리고 저장해 주세요.",
    "지금까지 작업을 요약해서 DB에 꼭 저장해줘", "이 내용을 작업 요약으로 남겨줘", "Summarize this conversation and save it", "Save a summary of our session",
    "Please save the current session summary.", "Write a recap of this session and save it.", "Create a session recap, then save it", "Summarize the current conversation briefly and save it",
    "Don't forget the tests. Write a recap and save it", "/recap 말고 이 작업을 요약해서 기록해 주세요. 잊지 말고 저장해줘"]) {
    f.setUser(text, `turn-ok-${++turn}`);
    assert.equal((await f.tool("memory_recap_save", recap)).status, "saved", text);
  }
  f.setUser("가".repeat(600), "turn-slash", `${RECAP_REQUEST_PREFIX}1-abc`);
  assert.equal((await f.tool("memory_recap_save", recap)).status, "saved");
  assert.equal(f.rows().length, turn + 1);

  // A request from an earlier turn does not authorize this one.
  f.setUser("다음 버그를 고쳐줘", "turn-next");
  f.page.entries.unshift(f.entry({ type: "user_message", text: "이 대화를 요약해서 저장해줘", clientMessageId: "old" }, 0, "turn-old"));
  assert.equal((await f.tool("memory_recap_save", recap)).reason, "no_explicit_request");
});

test("a refusal later in the same turn cancels an earlier recap request", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  const recap = { title: "작업 정리", summary: "인증 만료 처리를 정리했습니다." };
  const say = (...messages: [text: string, clientMessageId: string][]) => {
    f.page.entries = messages.map(([text, clientMessageId], index) => f.entry({ type: "user_message", text, clientMessageId }, index + 1));
  };
  const natural: [string, string] = ["이 대화를 요약해서 저장해줘", "c1"];
  const slash: [string, string] = ["작업 맥락을 정리해 저장해 주세요.", `${RECAP_REQUEST_PREFIX}1-abc`];
  for (const request of [natural, slash]) {
    for (const refusal of ["저장하지 마세요", "저장하지는 마세요", "남기지는 말아줘", "취소해줘", "아니 하지 마", "저장 취소", "never mind", "don't save it"]) {
      say(request, [refusal, "c2"]);
      assert.deepEqual(await f.tool("memory_recap_save", recap), { status: "skipped", reason: "no_explicit_request" }, refusal);
    }
  }
  assert.equal(f.rows().length, 0);
  say(slash, ["테스트 결과도 포함해줘", "c2"]);
  assert.equal((await f.tool("memory_recap_save", recap)).status, "saved");
  say(natural, ["저장하지 마세요", "c2"], ["다시 이 대화를 요약해서 저장해줘", "c3"]);
  assert.equal((await f.tool("memory_recap_save", recap)).status, "saved");
});

test("memory_recap_lookup uses the settings and database that are current after loading the session", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true, retentionDays: 90 });
  await f.call(recapSave, { ...await f.target(), title: "오래된 요약", summary: "45일 전에 저장함" });
  f.advanceDays(45);
  await f.call(recapSave, { ...await f.target(), title: "최근 요약", summary: "방금 저장함" });
  const refresh = f.handle.refresh;
  async function lookup(change: () => void) {
    f.handle.refresh = async () => { change(); return refresh(); };
    try { return (await f.tool("memory_recap_lookup", {})).recaps.map(({ title }) => title); } finally { f.handle.refresh = refresh; }
  }
  const settings = f.handlers["memory.recap-settings"]!;
  assert.deepEqual(await lookup(() => {}), ["최근 요약", "오래된 요약"]);
  assert.deepEqual(await lookup(() => settings({ retentionDays: 30 })), ["최근 요약"]);
  assert.deepEqual(await lookup(() => settings({ enabled: false })), []);
  settings({ enabled: true });
  assert.deepEqual(await lookup(() => { f.agent.background = true; }), []);
  f.agent.background = false;
  assert.deepEqual(await lookup(() => f.handlers["memory.database"]!({ path: f.databasePath })), []);
  assert.deepEqual(await lookup(() => {}), ["최근 요약"]);
});

test("memory_recap_save rechecks cancellation, settings, turn and database after reading the timeline", async (t) => {
  const f = setup(t);
  await f.call(recapSettings, { enabled: true });
  const refetch = f.handle.timeline.refetch;
  const controller = new AbortController();
  for (const [reason, change, signal] of [
    ["canceled", () => controller.abort(), controller.signal],
    ["recaps_disabled", () => f.handlers["memory.recap-settings"]!({ enabled: false }), undefined],
    ["unverified_turn", () => { f.agent.activeTurn = { turnId: "turn-2" }; }, undefined],
    ["database_changed", () => f.handlers["memory.database"]!({ path: join(f.dir, "other.sqlite") }), undefined],
  ] as [string, () => void, AbortSignal | undefined][]) {
    await f.call(recapSettings, { enabled: true });
    f.setUser("이 대화를 요약해서 저장해줘");
    f.handle.timeline.refetch = async () => { change(); return refetch(); };
    assert.deepEqual(await f.tool("memory_recap_save", { title: "작업 정리", summary: "조회 중 상태가 바뀌었습니다." }, signal),
      { status: "skipped", reason });
  }
  assert.equal(f.rows().length, 0);
  assert.equal((await f.call(recapSearch, { query: "" })).total, 0);
});
