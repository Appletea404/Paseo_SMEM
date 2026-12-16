import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { contributeMemory } from "../index.server.ts";

const day = 86_400_000;
type Card = { agentId: string; id: string; data: { suggestionId: string } };

function fixture(t: TestContext, settings = { learn: true, use: false }) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-suggest-"));
  const databasePath = join(dir, "memory.sqlite");
  const handlers: Record<string, (...args: any[]) => any> = {};
  const hooks: Record<string, (...args: any[]) => any> = {};
  const server = {
    addHook: (name: string, fn: (...args: any[]) => any) => { hooks[name] = fn; },
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  const state = { clock: Date.UTC(2026, 0, 5), failAppend: false, onAppend: undefined as (() => void) | undefined, cards: [] as Card[] };
  const cleanup = contributeMemory(server, join(dir, "settings.json"), () => state.clock);
  t.after(async () => { await cleanup?.(); rmSync(dir, { recursive: true, force: true }); });
  handlers["memory.database"]!({ path: databasePath });
  handlers["memory.auto-settings"]!(settings);
  // These cases exercise user-reviewed cards, including styles that can now be saved automatically.
  const { rules } = handlers["memory.style-settings"]!({});
  handlers["memory.style-settings"]!({ expected: rules, rules: { ...rules, repeatMode: "confirm" } });
  let seq = 0;
  let learnTool: AgentToolDefinition | undefined;

  function session(agentId: string, options: { provider?: string; projectId?: string | null; workspaceId?: string; agent?: object } = {}) {
    const { provider = "codex", projectId = "project-a", workspaceId = "workspace-a" } = options;
    const agent = { id: agentId, provider, workspaceId, parentAgentId: null as string | null, cwd: dir, title: null, labels: {} as Record<string, string>,
      activeTurn: null as { turnId: string } | null, background: false, internal: false, ...options.agent };
    const page = { agentId, projection: "projected", epoch: "epoch", endCursor: { epoch: "epoch", seq: 0 }, staleCursor: false, entries: [] as object[] };
    const handle = {
      id: agentId, cwd: dir, workspaceId, address: { serverId: "host-a" }, current: () => agent, refresh: async () => ({ agent }),
      timeline: {
        refetch: async () => ({ ...page, agent }),
        append: async (item: { id: string; kind: string; data: { suggestionId: string } }) => {
          if (item.kind !== "memory-suggestion") return { seq: 0, epoch: page.epoch };
          if (state.failAppend) { state.onAppend?.(); throw new Error("timeline unavailable"); }
          state.cards.push({ agentId, id: item.id, data: item.data });
          return { seq: state.cards.length, epoch: page.epoch };
        },
      },
    };
    const paseo = { agents: { ref: () => handle }, workspaces: { ref: () => ({ refresh: async () => ({ projectId, name: "workspace" }) }) } };
    const environment = { agent, paseo, signal: new AbortController().signal };
    const message = (text: string, turnId: string) => {
      seq += 2;
      page.endCursor.seq = seq;
      return { item: { type: "user_message", text, clientMessageId: `${turnId}-message` }, turnId, seqStart: seq, seqEnd: seq, provider };
    };
    async function complete(text: string, turnId: string = randomUUID()) {
      page.entries = [message(text, turnId)];
      agent.activeTurn = null;
      await hooks["agent.turn.after"]!({ agent, turnId, outcome: { kind: "completed" } }, environment);
    }
    async function suggest(text: string, options: { kind?: string; turnId?: string; earlier?: boolean } = {}) {
      const { kind = "preference", turnId = randomUUID(), earlier = true } = options;
      page.entries = [...(earlier ? [message("Please answer in Korean politely.", `${turnId}-earlier`)] : []), message("Answer briefly again, please.", turnId)];
      agent.activeTurn = { turnId };
      const opened = await hooks["agent.open.before"]!({ request: { ...agent, agentId, reason: "resume", purpose: "interactive", tools: [], appendSystemPrompt: [] } }, { paseo });
      const offered: AgentToolDefinition | undefined = opened.tools.find((item: { name: string }) => item.name === "memory_auto_learn");
      learnTool ??= offered;
      const tool = offered ?? learnTool;
      if (!tool) return "unavailable";
      const result = await tool.execute(tool.input.parse({ kind, text, suggest: true }), environment as unknown as Parameters<AgentToolDefinition["execute"]>[1]);
      return (result.structuredContent as { status: string }).status;
    }
    const offered = async () => (await hooks["agent.open.before"]!({ request: { ...agent, agentId, reason: "resume", purpose: "interactive", tools: [], appendSystemPrompt: [] } }, { paseo }))
      .tools.map((item: { name: string }) => item.name);
    return { agent, complete, suggest, offered };
  }
  function query<T = Record<string, unknown>>(sql: string, ...params: (string | number)[]) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try { return db.prepare(sql).all(...params).map((row) => ({ ...row })) as T[]; } finally { db.close(); }
  }
  async function repeat(text: string, times: number, options: Parameters<typeof session>[1] = {}) {
    for (let i = 0; i < times; i++) await session(randomUUID(), options).complete(text);
  }
  const card = (id = state.cards.at(-1)!.data.suggestionId) => handlers["memory.suggestion"]!({ suggestionId: id });
  const resolve = (input: object) => handlers["memory.suggestion.resolve"]!(input);
  async function pending(text: string) {
    const before = state.cards.length;
    await repeat(text, 3);
    assert.equal(state.cards.length, before + 1, text);
    const loaded = card();
    return { generation: loaded.generation, suggestionId: loaded.suggestion.id, revision: loaded.suggestion.revision };
  }
  const textOf = (id: string) => query<{ text: string }>("SELECT text FROM memory_suggestions WHERE id = ?", id)[0]!.text;
  return { state, handlers, databasePath, dir, session, query, repeat, card, resolve, pending, textOf };
}

for (const [provider, text] of [["claude", "존댓말로 짧게 답해줘"], ["codex", "커밋 전 테스트"], ["omp", "존댓말로 짧게 답해줘"], ["antigravity", "커밋 전 테스트"]]) {
  test(`${provider}: a short request repeated in three turns posts exactly one confirmation card`, async (t) => {
    const f = fixture(t);
    await f.repeat(text!, 2, { provider });
    assert.equal(f.state.cards.length, 0);
    await f.repeat(text!, 1, { provider });
    assert.equal(f.state.cards.length, 1);
    const [posted] = f.state.cards;
    assert.deepEqual(Object.keys(posted!.data), ["suggestionId"]);
    assert.equal(posted!.id, `memory-suggestion:${posted!.data.suggestionId}`);
    const { suggestion } = f.card();
    assert.deepEqual({ ...suggestion, id: undefined, revision: undefined }, { id: undefined, revision: undefined, status: "pending", text, origin: "repeat", occurrences: 3, localKind: "project", requestedScope: "host", savedScope: null });
    assert.deepEqual(f.query("SELECT count(*) AS n FROM auto_memories")[0]!.n, 0);
  });
}

test("punctuation and spacing share one key while separate projects never add up", async (t) => {
  const f = fixture(t);
  for (const project of ["project-a", "project-b", "project-c"]) await f.repeat("존댓말로 짧게 답해줘", 1, { projectId: project });
  assert.equal(f.state.cards.length, 0);
  await f.repeat("존댓말로 짧게 답해줘!", 1);
  await f.repeat("존댓말로 짧게 답해줘 !", 1);
  assert.equal(f.state.cards.length, 1);
  await f.repeat("Use the workspace layout notes.", 3, { projectId: null, workspaceId: "workspace-z" });
  assert.equal(f.card().suggestion.localKind, "workspace");
});

test("default and explicitly local repetitions have separate evidence and card scopes", async (t) => {
  const f = fixture(t);
  await f.repeat("제 선호는 이 프로젝트에서만 표로 정리해줘", 2);
  await f.repeat("표로 정리해줘", 1);
  assert.equal(f.state.cards.length, 0);
  await f.repeat("제 선호는 이 프로젝트에서만 표로 정리해줘", 1);
  const local = f.card().suggestion;
  assert.deepEqual([local.requestedScope, local.origin, local.occurrences], ["local", "repeat", 3]);
  await f.repeat("표로 정리해줘", 2);
  const { suggestion, generation } = f.card();
  assert.deepEqual([suggestion.requestedScope, suggestion.origin, suggestion.occurrences], ["host", "repeat", 3]);
  assert.equal(f.resolve({ action: "save", generation, suggestionId: suggestion.id, revision: suggestion.revision,
    scope: suggestion.requestedScope, text: suggestion.text }).status, "saved");
  assert.deepEqual(f.query("SELECT scope_kind, scope_id FROM auto_memories"), [{ scope_kind: "host", scope_id: "host-a" }]);
});

test("a re-run hook for the same turn counts once and stored occurrences hold no request text", async (t) => {
  const f = fixture(t);
  const text = "존댓말로 짧게 답해줘";
  const one = f.session("agent-one");
  await one.complete(text, "turn-1");
  await one.complete(text, "turn-1");
  await one.complete(text, "turn-1");
  assert.equal(f.state.cards.length, 0);
  const rows = f.query("SELECT * FROM repeat_occurrences");
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes("존댓말"), false);
  await one.complete(text, "turn-2");
  await one.complete(text, "turn-3");
  assert.equal(f.state.cards.length, 1);
});

test("unsafe, short, questioned, command, directive, child, background, scheduled and disabled inputs record nothing", async (t) => {
  const f = fixture(t);
  for (const text of ["토큰은 sk-abcdefghijklmnop 으로 써줘", "E:\\Work 폴더에 저장해줘", "https://example.com 기준으로 답해줘", "존댓말로 짧게 답해줄래?",
    "다시 해줘", "이거다시해보세요", "npm test 먼저 돌려줘", "git status", "go test 전체 돌려줘", "make test 먼저 해줘", "docker compose up 실행해줘", "앞으로 존댓말로 짧게 답해줘"]) await f.repeat(text, 3);
  for (const agent of [{ parentAgentId: "parent" }, { labels: { "paseo.parent-agent-id": "parent" } }, { background: true }, { labels: { "paseo.schedule-id": "s" } }]) {
    await f.repeat("존댓말로 짧게 답해줘", 3, { agent });
  }
  assert.deepEqual(f.query("SELECT count(*) AS n FROM repeat_occurrences")[0]!.n, 0);
  assert.equal(f.state.cards.length, 0);
  const disabled = fixture(t, { learn: false, use: false });
  await disabled.repeat("존댓말로 짧게 답해줘", 3);
  assert.deepEqual(disabled.query("SELECT count(*) AS n FROM repeat_occurrences")[0]!.n, 0);
});

test("saving an edited card stores one automatic memory and blocks both wordings", async (t) => {
  const f = fixture(t);
  const target = await f.pending("존댓말로 짧게 답해줘");
  for (const text of ["   ", "Use the password in replies.", "가".repeat(241)]) assert.deepEqual(f.resolve({ action: "save", ...target, text, scope: "local" }), { status: "invalid" });
  assert.deepEqual([f.card().suggestion.status, f.card().suggestion.revision], ["pending", 1]);
  assert.deepEqual(f.resolve({ action: "save", ...target, revision: 2, text: "답변은 존댓말로 짧게", scope: "local" }), { status: "conflict" });
  assert.deepEqual(f.resolve({ action: "save", ...target, text: "  답변은 존댓말로 짧게  ", scope: "local" }), { status: "saved" });
  assert.deepEqual(f.resolve({ action: "save", ...target, text: "답변은 존댓말로 짧게", scope: "local" }), { status: "conflict" });
  assert.deepEqual(f.resolve({ action: "dismiss", ...target, suggestionId: randomUUID() }), { status: "not_found" });
  const [row] = f.query<{ host_id: string; scope_kind: string; scope_id: string; kind: string; text: string; normalized: string; source: string }>("SELECT * FROM auto_memories");
  assert.deepEqual({ ...row, source: undefined }, { host_id: "host-a", scope_kind: "project", scope_id: "project-a", kind: "style", text: "답변은 존댓말로 짧게", normalized: "답변은 존댓말로 짧게", source: undefined });
  const source = JSON.parse(row!.source);
  assert.deepEqual([source.verification, source.version, source.origin, source.suggestionId], ["timeline-card", 3, "repeat", target.suggestionId]);
  assert.equal(row!.source.includes("존댓말"), false);
  assert.equal(f.handlers["memory.search"]!({ kind: "auto", query: "존댓말로" }).total, 1);
  assert.deepEqual([f.card(target.suggestionId).suggestion.status, f.card(target.suggestionId).suggestion.savedScope, f.card(target.suggestionId).suggestion.text], ["saved", "local", "답변은 존댓말로 짧게"]);
  f.state.clock += 20 * day;
  await f.repeat("존댓말로 짧게 답해줘", 3);
  await f.repeat("답변은 존댓말로 짧게", 3);
  assert.equal(f.state.cards.length, 1);
  const host = await f.pending("커밋 전 테스트");
  assert.deepEqual(f.resolve({ action: "save", ...host, text: "커밋 전 테스트 실행", scope: "host" }), { status: "saved" });
  assert.deepEqual(f.query("SELECT scope_kind, scope_id FROM auto_memories WHERE text = ?", "커밋 전 테스트 실행"), [{ scope_kind: "host", scope_id: "host-a" }]);
  await f.repeat("커밋 전 테스트", 3, { projectId: "project-b" });
  assert.equal(f.state.cards.length, 2);
});

test("a pending style is never applied if posting the card fails, it expires, or the user keeps the original", async (t) => {
  const f = fixture(t);
  const session = f.session("agent");
  await session.complete("앞으로 존댓말로");
  f.state.failAppend = true;
  await session.complete("앞으로 반말로");
  assert.equal(f.state.cards.length, 0);
  assert.deepEqual(f.query("SELECT status, text FROM memory_suggestions"), [{ status: "expired", text: "" }]);
  f.state.failAppend = false;
  await session.complete("앞으로 반말로");
  const { generation, suggestion } = f.card();
  assert.equal(suggestion.origin, "directive");
  f.state.clock += 7 * day;
  assert.equal(f.resolve({ generation, suggestionId: suggestion.id, revision: suggestion.revision, action: "save",
    scope: "local", text: suggestion.text, overlapToken: suggestion.overlap.token }).status, "expired");
  await session.complete("앞으로 반말로");
  const fresh = f.card();
  assert.equal(f.resolve({ generation, suggestionId: fresh.suggestion.id, revision: fresh.suggestion.revision, action: "dismiss" }).status, "dismissed");
  assert.deepEqual(f.query("SELECT text FROM auto_memories"), [{ text: "존댓말로" }]);
});

test("a second provider can act on the same pending change once without expiring the original card", async (t) => {
  const f = fixture(t);
  const a = f.session("original", { provider: "codex" });
  const b = f.session("next", { provider: "claude" });
  await a.complete("앞으로 존댓말로");
  await a.complete("앞으로 반말로");
  const first = f.card();
  f.state.failAppend = true;
  await b.complete("앞으로 반말로");
  assert.equal(f.card().suggestion.status, "pending");
  f.state.failAppend = false;
  await b.complete("앞으로 반말로", "second-turn");
  await b.complete("앞으로 반말로", "second-turn");
  assert.deepEqual(f.state.cards.map((card) => card.agentId), ["original", "next"]);
  assert.equal(f.state.cards[1]?.data.suggestionId, first.suggestion.id);
  assert.deepEqual(f.query("SELECT text FROM auto_memories"), [{ text: "존댓말로" }]);
  const { generation, suggestion } = f.card();
  assert.equal(suggestion.requestedScope, "host");
  const choice = { action: "save", generation, suggestionId: suggestion.id, revision: suggestion.revision, scope: suggestion.requestedScope,
    text: suggestion.text, overlapToken: suggestion.overlap.token };
  assert.equal(f.resolve(choice).status, "saved");
  assert.equal(f.resolve(choice).status, "conflict");
  assert.equal(f.card(first.suggestion.id).suggestion.status, "saved");
  await a.complete("앞으로 존댓말로");
  const back = f.card();
  assert.equal(f.resolve({ ...choice, suggestionId: back.suggestion.id, text: back.suggestion.text, overlapToken: back.suggestion.overlap.token }).status, "saved");
  await b.complete("앞으로 반말로", "second-turn");
  assert.equal(f.state.cards.length, 3);
});

test("editing a regular card into an overlapping style also requires approval to replace it", async (t) => {
  const f = fixture(t);
  await f.session("source").complete("앞으로 한국어로");
  const card = await f.pending("커밋 전 테스트");
  const change = { action: "save", ...card, scope: "local", text: "영어로" };
  const review = f.resolve(change);
  assert.equal(review.status, "overlap");
  assert.equal(review.overlap.existing[0].text, "한국어로");
  assert.equal(f.card().suggestion.status, "pending");
  assert.equal(f.resolve({ ...change, overlapToken: review.overlap.token }).status, "saved");
});

test("a user-requested comparison is still shown when all five background suggestion slots are full", async (t) => {
  const f = fixture(t);
  const a = f.session("explicit");
  await a.complete("앞으로 존댓말로");
  for (const text of ["목록은 번호로 정리", "출력은 한 블록으로", "예시는 두 개씩", "커밋 전 테스트", "답변 첫 줄에 요약"]) {
    await f.pending(text);
  }
  await a.complete("앞으로 반말로");
  assert.equal(f.state.cards.length, 6);
  assert.equal(f.card().suggestion.overlap.existing[0].text, "존댓말로");
  assert.deepEqual(f.query("SELECT text FROM auto_memories"), [{ text: "존댓말로" }]);
});

test("English styles keep their existing mute hashes and compare against Korean equivalents", async (t) => {
  const f = fixture(t);
  const target = await f.pending("Reply briefly.");
  const oldHash = createHash("sha256").update(JSON.stringify(["host-a", ["style", "briefly"]])).digest("hex");
  assert.equal(f.query("SELECT hash FROM memory_suggestions")[0]?.hash, oldHash);
  assert.equal(f.resolve({ action: "mute", ...target }).status, "muted");
  await f.repeat("Answer concisely.", 3);
  assert.equal(f.state.cards.length, 1);
  const a = f.session("english");
  await a.complete("앞으로 짧게");
  await a.complete("From now on, reply briefly.");
  assert.equal(f.state.cards.length, 1);
  await a.complete("앞으로 자세히");
  assert.deepEqual(f.card().suggestion.overlap.existing, [{ text: "짧게", scope: "host", groups: ["length"] }]);
});

test("an existing automatic memory is kept unchanged and reported as a duplicate", async (t) => {
  const f = fixture(t);
  const target = await f.pending("응답은 표로 정리해줘");
  const db = new DatabaseSync(f.databasePath);
  try { db.prepare("INSERT INTO auto_memories VALUES (?, ?, ?, ?, ?, ?, ?)").run("host-a", "project", "project-a", "preference", "결과는 표로 정리", "결과는 표로 정리", "original source"); } finally { db.close(); }
  assert.deepEqual(f.resolve({ action: "save", ...target, text: "결과는  표로 정리", scope: "local" }), { status: "duplicate" });
  assert.deepEqual(f.query("SELECT text, source FROM auto_memories"), [{ text: "결과는 표로 정리", source: "original source" }]);
  assert.equal(f.card().suggestion.status, "saved");
});

test("a replaced database rejects old card actions", async (t) => {
  const f = fixture(t);
  const target = await f.pending("존댓말로 짧게 답해줘");
  f.handlers["memory.database"]!({ path: f.databasePath });
  assert.deepEqual(f.resolve({ action: "dismiss", ...target }), { status: "conflict" });
  assert.deepEqual(f.resolve({ action: "dismiss", ...target, generation: f.card().generation }), { status: "dismissed" });
});

test("dismissal blocks for 30 days, muting blocks permanently and stale cards expire after 7 days", async (t) => {
  const f = fixture(t);
  const dismissed = await f.pending("존댓말로 짧게 답해줘");
  assert.deepEqual(f.resolve({ action: "dismiss", ...dismissed }), { status: "dismissed" });
  const muted = await f.pending("커밋 전 테스트");
  assert.deepEqual(f.resolve({ action: "mute", ...muted }), { status: "muted" });
  assert.deepEqual([f.textOf(dismissed.suggestionId), f.textOf(muted.suggestionId), f.card(muted.suggestionId).suggestion.text], ["", "", ""]);
  await f.repeat("존댓말로 짧게 답해줘", 3);
  await f.repeat("커밋 전 테스트", 3);
  assert.equal(f.state.cards.length, 2);
  f.state.clock += 31 * day;
  await f.repeat("커밋 전 테스트", 3);
  assert.equal(f.state.cards.length, 2);
  await f.repeat("존댓말로 짧게 답해줘", 3);
  assert.equal(f.state.cards.length, 3);
  for (const text of ["답변 첫 줄에 요약", "표는 짧게 정리", "코드는 한 블록으로"]) await f.pending(text);
  const fifth = await f.pending("링크 없이 설명해줘");
  await f.repeat("예시는 하나만 보여줘", 3);
  assert.equal(f.state.cards.length, 7);
  f.state.clock += 7 * day;
  assert.deepEqual([f.card(fifth.suggestionId).suggestion.status, f.textOf(fifth.suggestionId)], ["expired", ""]);
  assert.deepEqual(f.resolve({ action: "dismiss", ...fifth }), { status: "conflict" });
  await f.repeat("예시는 하나만 보여줘", 1);
  assert.equal(f.state.cards.length, 8);
  assert.equal(f.card().suggestion.occurrences, 4);
  const late = await f.pending("목록은 번호로 정리");
  f.state.clock += 7 * day;
  assert.deepEqual(f.resolve({ action: "dismiss", ...late }), { status: "expired" });
  assert.equal(f.textOf(late.suggestionId), "");
});

test("agent suggestions need an earlier user turn, stay unsaved and respect turn, session and host limits", async (t) => {
  const f = fixture(t);
  const agent = f.session("agent-a");
  assert.equal(await agent.suggest("답변은 존댓말로 짧게 작성", { earlier: false }), "skipped");
  assert.equal(await agent.suggest("답변은 존댓말로 짧게 작성", { kind: "procedure" }), "skipped");
  assert.equal(await agent.suggest("답변은 존댓말로 짧게 작성", { turnId: "turn-x" }), "suggested");
  assert.deepEqual([f.card().suggestion.origin, f.card().suggestion.occurrences], ["agent", 1]);
  assert.equal(f.card().suggestion.requestedScope, "host");
  assert.deepEqual(f.query("SELECT count(*) AS n FROM auto_memories")[0]!.n, 0);
  const repeated = f.session("agent-a");
  await f.repeat("존댓말로 짧게 답해줘", 2);
  await repeated.complete("존댓말로 짧게 답해줘", "turn-x");
  assert.equal(f.state.cards.length, 1);
  assert.deepEqual(f.resolve({ action: "dismiss", generation: f.card().generation, suggestionId: f.card().suggestion.id, revision: 1 }), { status: "dismissed" });
  assert.equal(await agent.suggest("코드 설명은 세 줄 이내"), "suggested");
  assert.equal(await agent.suggest("표 대신 목록으로 정리"), "suggested");
  assert.equal(await agent.suggest("예시는 한 개만 보여주기"), "limited");
  for (let i = 0; i < 3; i++) assert.equal(await f.session(`other-${i}`).suggest(`출력 형식 규칙 번호 ${"가나다"[i]}`), "suggested");
  assert.equal(await f.session("other-last").suggest("마지막 출력 형식 규칙"), "limited");
  const child = f.session("agent-child", { agent: { parentAgentId: "agent-a" } });
  assert.deepEqual(await child.offered(), ["memory_lookup"]);
  assert.equal(await child.suggest("하위 세션의 출력 규칙"), "skipped");
  f.handlers["memory.auto-settings"]!({ learn: false });
  const disabled = f.session("agent-b");
  assert.equal((await disabled.offered()).includes("memory_auto_learn"), false);
  assert.equal(await disabled.suggest("학습이 꺼진 세션의 규칙"), "skipped");
  assert.equal(f.state.cards.length, 6);
});

test("a card that cannot be posted expires and the next repetition can post again", async (t) => {
  const f = fixture(t);
  await f.repeat("존댓말로 짧게 답해줘", 2);
  f.state.failAppend = true;
  await f.repeat("존댓말로 짧게 답해줘", 1);
  assert.deepEqual(f.query("SELECT status, revision, text FROM memory_suggestions"), [{ status: "expired", revision: 2, text: "" }]);
  f.state.failAppend = false;
  await f.repeat("존댓말로 짧게 답해줘", 1);
  assert.equal(f.state.cards.length, 1);
  assert.deepEqual([f.card().suggestion.status, f.card().suggestion.occurrences], ["pending", 4]);
});

test("an open card in one project does not stop the same request from being counted in another", async (t) => {
  const f = fixture(t);
  const first = await f.pending("존댓말로 짧게 답해줘");
  await f.repeat("존댓말로 짧게 답해줘", 2, { projectId: "project-b" });
  assert.equal(f.state.cards.length, 1);
  await f.repeat("존댓말로 짧게 답해줘", 1, { projectId: "project-b" });
  assert.equal(f.state.cards.length, 2);
  assert.deepEqual(f.query("SELECT local_id, status FROM memory_suggestions ORDER BY created_at_ms, local_id"),
    [{ local_id: "project-a", status: "pending" }, { local_id: "project-b", status: "pending" }]);
  await f.repeat("존댓말로 짧게 답해줘", 3);
  assert.equal(f.state.cards.length, 2);
  assert.equal(f.card(first.suggestionId).suggestion.status, "pending");
});

test("an unpublished card is cleared after the same database reconnects but not in a different database", async (t) => {
  const f = fixture(t);
  await f.repeat("존댓말로 짧게 답해줘", 2);
  f.state.failAppend = true;
  f.state.onAppend = () => f.handlers["memory.database"]!({ path: `${f.dir}${sep}.${sep}memory.sqlite` });
  await f.repeat("존댓말로 짧게 답해줘", 1);
  assert.deepEqual(f.query("SELECT status, text FROM memory_suggestions"), [{ status: "expired", text: "" }]);
  await f.repeat("커밋 전 테스트", 2);
  f.state.onAppend = () => f.handlers["memory.database"]!({ path: join(f.dir, "other.sqlite") });
  await f.repeat("커밋 전 테스트", 1);
  assert.deepEqual(f.query("SELECT status, text FROM memory_suggestions WHERE status = 'pending'"), [{ status: "pending", text: "커밋 전 테스트" }]);
});

test("ordinary English sentences starting with command-like words are still suggested", async (t) => {
  const f = fixture(t);
  await f.repeat("Make each response concise.", 3);
  assert.equal(f.state.cards.length, 1);
  assert.equal(f.card().suggestion.text, "Make each response concise.");
});

test("muting one card mutes every open card for the same request on the host", async (t) => {
  const f = fixture(t);
  const first = await f.pending("존댓말로 짧게 답해줘");
  await f.repeat("존댓말로 짧게 답해줘", 3, { projectId: "project-b" });
  const second = { generation: f.card().generation, suggestionId: f.card().suggestion.id, revision: f.card().suggestion.revision };
  assert.notEqual(second.suggestionId, first.suggestionId);
  assert.deepEqual(f.resolve({ action: "mute", ...first }), { status: "muted" });
  assert.deepEqual([f.card(second.suggestionId).suggestion.status, f.card(second.suggestionId).suggestion.text], ["muted", ""]);
  assert.deepEqual(f.resolve({ action: "save", ...second, text: "존댓말로 짧게 답해줘", scope: "local" }), { status: "conflict" });
  assert.deepEqual(f.query("SELECT count(*) AS n FROM repeat_occurrences")[0]!.n, 0);
  await f.repeat("존댓말로 짧게 답해줘", 3, { projectId: "project-c" });
  assert.equal(f.state.cards.length, 2);
});
