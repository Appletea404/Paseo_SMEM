import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import ts from "typescript";
import { contributeMemory } from "../index.server.ts";
import { memoryChange, memoryChangeItem, memoryChangeResolve, managementSettings, type MemoryChangeView } from "../shared/contracts.ts";
import { RECAP_REQUEST_PREFIX } from "../shared/recaps.ts";
import { normalized } from "./auto-memory.ts";
import { changeIntent, mentionsChangeRequest } from "./changes.ts";
import { MemoryService, type CleanupProposal } from "./memory.ts";

const day = 86_400_000;
const host = { kind: "host", id: "host-a" };

test("only a direct request to delete or reword a saved memory counts as a change request", () => {
  const forget = [
    "저장된 기억에서 '간결하게' 항목을 지워줘", "저장된 '한국어로 답해줘' 기억 삭제해줘", "기억해 둔 테스트 이름 선호를 삭제해 주세요.", "장기기억에서 npm test 절차를 잊어줘",
    "이 프로젝트에 저장된 규칙을 전부 삭제해줘", "저장된 기억을 삭제해줘. 고마워", "저장된 기억 중 이모지 쓰지 말라는 선호를 삭제해줘", "저장된 실패 보고 기억을 삭제해 주세요",
    "저장된 테스트 이름 선호를 삭제해 주세요.", "Delete the saved preference about test names.", "Please forget my saved response style", "Remove 'reply briefly' from my saved memories",
  ];
  const revise = [
    "저장된 말투를 '반말로'로 바꿔 주세요.", "저장된 답변 스타일을 더 간결하게 바꿔줘", "저장된 선호 '한국어로'를 '영어로'로 바꿔줘", "저장된 테스트 기억을 수정해줘",
    'Change the saved preference about test names to "Include the failing test name."', "Update my stored test procedure to use npm test",
  ];
  for (const text of forget) assert.equal(changeIntent(text), "forget", text);
  for (const text of revise) assert.equal(changeIntent(text), "revise", text);
  for (const text of [
    // Negations, questions and later refusals.
    "저장된 기억을 삭제하지 마", "저장된 기억을 삭제할까요?", "저장된 기억을 삭제해줘?", "저장된 기억을 어떻게 삭제하나요", "저장된 기억을 수정하지 말고 삭제해줘",
    "저장된 기억을 삭제해줘. 아니 취소", "저장된 기억을 삭제해줘. 아니야, 하지 마", "저장된 기억을 삭제해줘, 아니 취소해줘", "Don't delete the saved preference",
    "How do I delete a saved memory?", "Can you delete the saved memory?", "Delete the saved memory. Never mind.",
    // Quoted, translated or explained wording.
    '"저장된 기억을 삭제해줘"를 영어로 번역해줘', "저장된 기억을 삭제해줘를 영어로 번역해줘", "다음 문장을 번역해줘: 저장된 기억을 삭제해줘", "> 저장된 기억을 삭제해줘", "```\n저장된 기억을 삭제해줘\n```",
    "저장된 기억을 삭제해줘라고 말하면 어떻게 돼", 'Explain "delete the saved memory"',
    // Both actions at once.
    "저장된 기억을 수정하거나 삭제해줘", "저장된 말투 기억을 삭제해줘. 저장된 절차 기억은 수정해줘", "Change or delete the saved preference",
    // Work on code or on something else that happens to be saved.
    "저장된 기억 화면을 고쳐줘", "저장된 규칙 파일을 삭제해줘", "저장된 파일을 삭제해줘", "기억 저장 버튼 삭제해줘", "저장된 기억을 조회하는 함수를 삭제해줘", "저장된 기억 삭제 기능을 수정해줘",
    "저장된 기억을 참고해서 규칙을 바꿔줘", "저장된 기억을 읽고 파일을 고쳐줘", "이 파일의 스타일을 수정해줘", "말투 바꿔줘", "앞으로 간결하게 답해줘",
    "Delete the saved memory table from the schema", "Update the saved memories page", "Remove the memory leak", `저장된 기억을 삭제해줘 ${"가".repeat(500)}`,
  ]) assert.equal(changeIntent(text), undefined, text);
  const started = performance.now();
  for (const noise of ["저장된 기억 ", "좀 다 전부 ", "기억 중 항목 ", "제가 ", "가 로 ", " "]) changeIntent(`저장된 기억 ${noise.repeat(500)}`.slice(0, 500));
  assert.ok(performance.now() - started < 1_000);
});

test("a refusal counts wherever it appears, quotes may span lines, and a withdrawn request is still not a preference", () => {
  for (const text of ["저장된 기억을 삭제해줘. 취소", "저장된 기억을 삭제해줘, 취소", "저장된 말투를 반말로 바꿔줘. 아니야", "Delete the saved memory about tests, never mind.",
    "Delete the saved memory about tests - actually no", "Delete the saved memory. Cancel that.", "저장된 말투 기억을 삭제해줘. 저장된 절차 기억은 수정해줘"]) {
    assert.deepEqual([changeIntent(text), mentionsChangeRequest(text)], [undefined, true], text);
  }
  for (const text of ["“첫 줄\n저장된 기억을 삭제해줘\n끝”", '"first line\nDelete the saved memory.\n"', "‘메모\n저장된 기억을 삭제해줘\n’", "'메모\n저장된 기억을 삭제해줘\n'",
    "로그를 봐줘: “첫 줄\n저장된 기억을 삭제해줘", "커밋 전 테스트 이름을 알려 주세요"]) {
    assert.deepEqual([changeIntent(text), mentionsChangeRequest(text)], [undefined, false], text);
  }
  // Wording that describes the memory is not a refusal, and a new request after a refusal counts.
  for (const text of ["저장된 기억 중 커밋하지 말라는 선호를 삭제해줘", "저장된 기억 중 사용하지 않는 항목을 삭제해줘", "Delete the saved preference that says don't use emojis",
    "Delete the saved preference about the cancel button", "저장된 기억을 삭제해줘. 취소. 저장된 말투 기억을 삭제해줘",
    "저장된 커밋하지 말라는 기억을 삭제해줘", "저장된 기억 중 커밋하지 말란 선호를 삭제해줘",
    "저장된 규칙 중 파일을 지우지 말라고 한 항목을 지워줘"]) assert.equal(changeIntent(text), "forget", text);
  // The same ending is a refusal when it closes the sentence. Asking to keep a memory is about managing it too.
  for (const text of ["저장된 기억을 삭제해줘. 지우지 말라.", "저장된 기억을 삭제해줘. 지우지 말라", "저장된 기억을 삭제해줘. 지우지 말라고.", "저장된 기억을 삭제해줘. 지우지 말라고 한 거야.", "저장된 기억을 삭제해줘. 저장된 기억 삭제 금지.",
    ...["앞으로", "앞으로도", "앞으로는", "다음부터", "다음부터는", "이제부터", "이제부터는", "항상"].map((trigger) => `${trigger} 저장된 기억을 삭제하지 마`),
    ...["From now on,", "Always", "Going forward,", "From now on, please"].map((trigger) => `${trigger} don't delete the saved preference`),
    "그리고 앞으로는 저장된 말투를 바꾸지 마", "Delete the saved memory about tests. Never delete the saved memory about tests.", "저장된 기억을 삭제하지 마", "저장된 말투를 바꾸지 말아 주세요", "저장된 기억 삭제는 취소해줘",
    "Don't delete the saved preference", "Please do not change my saved response style"]) {
    assert.deepEqual([changeIntent(text), mentionsChangeRequest(text)], [undefined, true], text);
  }
  // Here the words name the memory to delete.
  assert.equal(changeIntent("저장된 규칙 중 파일 삭제 금지 항목을 지워줘"), "forget");
  for (const text of ["파일을 삭제하지 마", "항상 파일을 삭제하지 마", "From now on, don't delete the saved files", "앞으로 파일을 삭제하지 마", "저장된 기억 화면을 바꾸지 마", "앞으로 커밋하지 마", "Don't delete the saved files"]) assert.equal(mentionsChangeRequest(text), false, text);
  const started = performance.now();
  for (const noise of ["저장된 기억 ", "기억 삭제 ", "좀 다 전부 ", "제가 ", "하지 ", " "]) for (const lead of ["저장된 기억 ", "앞으로 ", "지우지 말라고 한 ", ""]) mentionsChangeRequest(`${lead}${noise.repeat(500)}`.slice(0, 500));
  assert.ok(performance.now() - started < 1_000);
});

type Notice = { id: string; kind: string; data: object };

function fixture(t: TestContext, options: { chatEdits?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-change-"));
  const path = join(dir, "memory.sqlite");
  const handlers: Record<string, (...args: any[]) => any> = {};
  const hooks: Record<string, (...args: any[]) => any> = {};
  const server = {
    addHook: (name: string, fn: (...args: any[]) => any) => { hooks[name] = fn; },
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  const state = { clock: Date.UTC(2026, 5, 1), failAppend: false, failWorkspace: false, host: "host-a", projectId: "project-a" as string | null, notices: [] as Notice[], beforeRefetch: () => {} };
  const cleanup = contributeMemory(server, join(dir, "settings.json"), () => state.clock);
  t.after(async () => { await cleanup(); rmSync(dir, { recursive: true, force: true }); });
  handlers["memory.database"]!({ path });
  if (options.chatEdits !== false) handlers["memory.management-settings"]!({ chatEdits: true });
  const agent = {
    id: "agent", provider: "claude", workspaceId: "workspace-a", parentAgentId: null as string | null, cwd: dir, labels: {} as Record<string, string>,
    activeTurn: { turnId: "turn-1" } as { turnId: string } | null, background: false, internal: false,
  };
  const page = { agentId: agent.id, projection: "canonical", epoch: "e", entries: [] as object[] };
  const handle = {
    id: agent.id, cwd: dir, workspaceId: agent.workspaceId, address: { get serverId() { return state.host; } }, current: () => agent, refresh: async () => ({ agent }),
    timeline: {
      refetch: async () => { state.beforeRefetch(); return { ...page, agent }; },
      append: async (item: Notice) => {
        if (state.failAppend) throw new Error("timeline unavailable");
        state.notices.push(item);
        return { seq: 1, epoch: "e" };
      },
    },
  };
  const paseo = {
    agents: { ref: () => handle }, hosts: { list: async () => ({ self: { serverId: state.host } }) },
    workspaces: { ref: () => ({ refresh: async () => {
      if (state.failWorkspace) throw new Error("workspace unavailable");
      return { projectId: state.projectId, name: "w" };
    } }) },
  };
  const environment = { paseo, agent, signal: new AbortController().signal };
  const open = (changes: object = {}): Promise<{ tools: AgentToolDefinition[]; appendSystemPrompt?: string[] }> => hooks["agent.open.before"]!({
    request: { ...agent, agentId: agent.id, reason: "resume", purpose: "interactive", tools: [], ...changes },
  }, environment);
  let tool: AgentToolDefinition | undefined;
  function say(text: string, turnId: string = randomUUID(), clientMessageId = `m-${turnId}`) {
    agent.activeTurn = { turnId };
    page.entries = [{ item: { type: "user_message", text, clientMessageId }, turnId, seqStart: 1, seqEnd: 1, provider: agent.provider }];
  }
  async function call(input: object, signal = environment.signal) {
    tool ??= (await open()).tools.find(({ name }) => name === "memory_change_request")!;
    const result = await tool.execute(tool.input.parse(input), { ...environment, signal } as unknown as Parameters<AgentToolDefinition["execute"]>[1]);
    return result.structuredContent as { status: string; reason?: string; matches?: number };
  }
  async function forget(query: string, text = "저장된 기억을 삭제해줘", turnId?: string) {
    say(text, turnId);
    return call({ action: "forget", query });
  }
  async function complete(text: string) {
    const turnId = randomUUID();
    say(text, turnId);
    agent.activeTurn = null;
    await hooks["agent.turn.after"]!({ agent, turnId, outcome: { kind: "completed" } }, environment);
  }
  function write(run: (db: DatabaseSync) => void) {
    const db = new DatabaseSync(path);
    try { run(db); } finally { db.close(); }
  }
  function save(text: string, scope = host, kind = "preference", hostId = "host-a") {
    write((db) => db.prepare("INSERT INTO auto_memories VALUES (?, ?, ?, ?, ?, ?, ?)").run(hostId, scope.kind, scope.id, kind, text, normalized(text), JSON.stringify({ id: randomUUID() })));
  }
  const approve = (text: string, pin = false, scope: object = { kind: "host" }) =>
    handlers["memory.create"]!({ generation: handlers["memory.status"]!({}).generation, scope, text, pin }, { paseo: { ...paseo, projects: { list: async () => ({ projects: [{ projectId: "project-a" }] }) } } });
  const texts = (kind = "auto") => handlers["memory.search"]!({ kind, query: "" }).memories.map((item: { text: string }) => item.text);
  async function view(requestId = memoryChangeItem.schema.parse(state.notices.at(-1)!.data).requestId, remove?: number[]) {
    const { generation, request } = memoryChange.output.parse(await handlers["memory.change"]!(memoryChange.input.parse({ requestId, remove }), { paseo }));
    assert.ok(generation);
    return { generation, request: request! };
  }
  async function resolve(input: object) {
    return memoryChangeResolve.output.parse(await handlers["memory.change.resolve"]!(memoryChangeResolve.input.parse(input), { paseo }));
  }
  async function apply(remove: number[], update?: { position: number; text: string; overlapToken?: string }) {
    const { generation, request } = await view();
    return resolve({ action: "apply", generation, requestId: request.id, revision: request.revision, ...selection(request, remove, update) });
  }
  function query(sql: string) {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
  }
  return { state, handlers, agent, environment, open, say, call, forget, complete, save, approve, texts, view, resolve, apply, query, write };
}

function selection(request: MemoryChangeView, remove: number[], update?: { position: number; text: string; overlapToken?: string }) {
  const target = (position: number) => {
    const { text, sourceHash } = request.targets.find((item) => item.position === position)!;
    return { position, expectedText: text, expectedSourceHash: sourceHash };
  };
  return { remove: remove.map(target), ...(update ? { update: { ...target(update.position), ...update } } : {}) };
}

test("the change tool is off by default and is added last, only to supported top-level conversations", async (t) => {
  const f = fixture(t, { chatEdits: false });
  const names = async (changes?: object) => (await f.open(changes)).tools.map(({ name }) => name);
  assert.deepEqual(managementSettings.output.parse(f.handlers["memory.management-settings"]!({})), { chatEdits: false, cleanup: false });
  assert.deepEqual(await names(), ["memory_propose", "memory_lookup"]);
  assert.deepEqual(f.handlers["memory.management-settings"]!({ chatEdits: true }), { chatEdits: true, cleanup: false });
  f.handlers["memory.auto-settings"]!({ learn: true, use: true });
  f.handlers["memory.recap-settings"]!({ enabled: true });
  assert.equal((await names()).at(-1), "memory_change_request");
  assert.equal((await names()).length, 7);
  for (const change of [{ provider: "other" }, { parentAgentId: "p" }, { background: true }, { labels: { "smem-auto": "off" } }, { labels: { "paseo.schedule-id": "s" } },
    { purpose: "history" }, { capabilities: { tools: true, disabledTools: ["memory_change_request"], appendSystemPrompt: true } }]) {
    assert.ok(!(await names(change)).includes("memory_change_request"), JSON.stringify(change));
  }
});

test("a request posts only an ID, tells the agent only a count, and deletes nothing until it is confirmed", async (t) => {
  const f = fixture(t);
  f.save("Include the failing test name.");
  f.save("Keep commit messages short.");
  const result = await f.forget("failing", undefined, "turn-1");
  assert.deepEqual(result, { status: "suggested", matches: 1 });
  assert.equal(f.state.notices.length, 1);
  const [notice] = f.state.notices;
  const { requestId } = memoryChangeItem.schema.parse(notice!.data);
  assert.deepEqual([notice!.kind, notice!.id], ["memory-change", `memory-change:${requestId}`]);
  assert.equal(f.texts().length, 2);
  assert.deepEqual(await f.forget("commit", undefined, "turn-1"), { status: "pending" });
  assert.ok(!JSON.stringify(f.query("SELECT * FROM memory_change_requests JOIN memory_change_targets ON request_id = id")).includes("failing"));
  assert.deepEqual(await f.apply([0]), { status: "applied" });
  assert.deepEqual(f.texts(), ["Keep commit messages short."]);
  const { request } = await f.view();
  assert.deepEqual([request.status, request.targets], ["applied", []]);
  assert.deepEqual(await f.forget("commit", undefined, "turn-1"), { status: "duplicate" });
  assert.equal(f.state.notices.length, 1);
});

test("the current user message must ask for exactly the requested action", async (t) => {
  const f = fixture(t);
  f.save("Include the failing test name.");
  for (const [text, reason] of [["테스트를 실행해줘", "no_explicit_request"], ["저장된 기억을 'x'로 수정해줘", "no_explicit_request"], ["저장된 기억을 삭제할까요?", "no_explicit_request"]]) {
    assert.deepEqual(await f.forget("failing", text), { status: "skipped", reason }, text);
  }
  f.say("저장된 기억을 삭제해줘", "slash", `${RECAP_REQUEST_PREFIX}1`);
  assert.equal((await f.call({ action: "forget", query: "failing" })).reason, "recap_request");
  f.say("저장된 기억을 삭제해줘", "no-client-id", "");
  assert.equal((await f.call({ action: "forget", query: "failing" })).reason, "unverified_turn");
  f.say("저장된 기억을 수정해줘");
  assert.equal((await f.call({ action: "revise", query: "failing", text: "Use password hunter2" })).reason, "filtered_text");
  f.agent.background = true;
  assert.equal((await f.forget("failing")).reason, "ineligible_session");
  f.agent.background = false;
  const controller = new AbortController();
  f.state.beforeRefetch = () => controller.abort();
  f.say("저장된 기억을 삭제해줘");
  assert.equal((await f.call({ action: "forget", query: "failing" }, controller.signal)).reason, "canceled");
  f.state.beforeRefetch = () => { f.handlers["memory.management-settings"]!({ chatEdits: false }); };
  assert.equal((await f.forget("failing")).reason, "chat_edits_disabled");
  assert.deepEqual(f.query("SELECT * FROM memory_change_requests"), []);
  assert.equal(f.state.notices.length, 0);
});

test("matches come only from this host, project and workspace, and several matches need a choice", async (t) => {
  const f = fixture(t);
  f.save("Report alpha one");
  f.save("Report alpha two", { kind: "project", id: "project-a" });
  f.save("Report alpha elsewhere", { kind: "project", id: "project-b" });
  f.save("Report alpha other host", { kind: "host", id: "host-b" }, "preference", "host-b");
  await f.approve("Approved alpha three", true);
  assert.deepEqual(await f.forget("missing"), { status: "no_match", matches: 0 });
  assert.deepEqual(await f.forget("alpha"), { status: "suggested", matches: 3 });
  const { request } = await f.view();
  assert.deepEqual(request.targets.map(({ text }) => text), ["Approved alpha three", "Report alpha two", "Report alpha one"]);
  assert.deepEqual(await f.apply([]), { status: "invalid" });
  assert.deepEqual(await f.apply([0, 2]), { status: "applied", unpinned: true });
  assert.deepEqual(f.texts(), ["Report alpha other host", "Report alpha elsewhere", "Report alpha two"]);
  assert.deepEqual(f.texts("approved"), []);
  for (let i = 0; i < 5; i++) f.save(`Report alpha extra ${i}`);
  assert.deepEqual(await f.forget("alpha"), { status: "too_many_matches", matches: 6 });
  assert.equal(f.state.notices.length, 1);
});

test("five cards can wait per host, cards expire after seven days, and viewing a card writes nothing", async (t) => {
  const f = fixture(t);
  f.save("Report alpha one");
  for (let i = 0; i < 5; i++) assert.equal((await f.forget("alpha")).status, "suggested");
  assert.deepEqual(await f.forget("alpha"), { status: "limited" });
  f.state.clock += 7 * day;
  const { generation, request } = await f.view();
  assert.deepEqual([request.status, request.targets], ["expired", []]);
  assert.deepEqual(f.query("SELECT DISTINCT status, revision FROM memory_change_requests"), [{ status: "pending", revision: 1 }]);
  assert.deepEqual(await f.resolve({ action: "dismiss", generation, requestId: request.id, revision: 1 }), { status: "expired" });
  assert.equal((await f.forget("alpha")).status, "suggested");
  assert.equal(f.texts().length, 1);
});

test("a card that cannot be posted expires, and the user can ask again", async (t) => {
  const f = fixture(t);
  t.mock.method(console, "warn", () => {});
  f.save("Report alpha one");
  f.state.failAppend = true;
  assert.deepEqual(await f.forget("alpha"), { status: "skipped", reason: "card_unavailable" });
  assert.deepEqual(f.query("SELECT status FROM memory_change_requests"), [{ status: "expired" }]);
  f.state.failAppend = false;
  assert.equal((await f.forget("alpha")).status, "suggested");
});

test("a changed memory, card, database or host makes a card unusable without changing anything", async (t) => {
  const f = fixture(t);
  f.save("Report alpha one");
  await f.forget("alpha");
  const { generation, request } = await f.view();
  const input = { action: "apply", generation, requestId: request.id, revision: request.revision, ...selection(request, [0]) };
  assert.deepEqual(await f.resolve({ ...input, remove: [{ ...input.remove[0], expectedText: "other" }] }), { status: "conflict" });
  assert.deepEqual(await f.resolve({ ...input, revision: 9 }), { status: "conflict" });
  assert.deepEqual(await f.resolve({ ...input, generation: "stale" }), { status: "conflict" });
  f.state.host = "host-b";
  assert.deepEqual(await f.resolve(input), { status: "not_found" });
  assert.equal((await f.view()).request, null);
  f.state.host = "host-a";
  f.write((db) => db.exec(`UPDATE auto_memories SET source = '{"id":"new"}'`));
  assert.deepEqual(await f.resolve(input), { status: "conflict" });
  assert.deepEqual((await f.view()).request.targets.map(({ available, text }) => [available, text]), [[false, ""]]);
  assert.equal(f.texts().length, 1);
  assert.deepEqual(await f.resolve({ action: "dismiss", generation, requestId: request.id, revision: 1 }), { status: "dismissed" });
});

test("rewording an overlapping style needs the comparison, and deleting a style shows which one returns", async (t) => {
  const f = fixture(t);
  f.save("한국어로", host, "style");
  f.save("존댓말로", host, "style");
  f.say("저장된 말투를 '반말로'로 바꿔줘");
  assert.equal((await f.call({ action: "revise", query: "존댓말", text: "반말로" })).status, "suggested");
  assert.equal((await f.view()).request.proposedText, "반말로");
  const first = await f.apply([], { position: 0, text: "반말로" });
  assert.equal(first.status, "overlap");
  assert.deepEqual(first.overlap?.existing.map(({ text }) => text), ["존댓말로"]);
  assert.deepEqual(f.texts(), ["존댓말로", "한국어로"]);
  assert.deepEqual(await f.apply([], { position: 0, text: "반말로", overlapToken: first.overlap!.token }), { status: "applied" });
  assert.deepEqual(f.texts(), ["반말로", "존댓말로", "한국어로"]);

  await f.forget("말로");
  const { request } = await f.view();
  assert.deepEqual(request.targets.map(({ text }) => text), ["반말로", "존댓말로"]);
  assert.deepEqual(request.revealed, []);
  assert.deepEqual((await f.view(request.id, [0])).request.revealed, ["존댓말로"]);
  assert.deepEqual((await f.view(request.id, [0, 1])).request.revealed, []);
  assert.deepEqual(await f.apply([0]), { status: "applied", revealed: ["존댓말로"] });
});

test("rewording reports a duplicate or invalid text and leaves the memory alone", async (t) => {
  const f = fixture(t);
  f.save("Report alpha one");
  f.save("Report beta two");
  f.say("저장된 기억을 수정해줘");
  await f.call({ action: "revise", query: "alpha", text: "Report beta two" });
  assert.deepEqual(await f.apply([], { position: 0, text: "Report beta two" }), { status: "duplicate" });
  assert.deepEqual(await f.apply([], { position: 0, text: "Send it to a@example.com" }), { status: "invalid" });
  assert.deepEqual(await f.apply([0]), { status: "invalid" });
  assert.deepEqual(f.texts(), ["Report beta two", "Report alpha one"]);
  assert.deepEqual(await f.apply([], { position: 0, text: " Report gamma three " }), { status: "applied" });
  assert.deepEqual(f.texts(), ["Report beta two", "Report gamma three"]);
});

test("change requests are never learned, even when repeated with the cards turned off", async (t) => {
  const f = fixture(t, { chatEdits: false });
  f.handlers["memory.auto-settings"]!({ learn: true });
  for (let i = 0; i < 4; i++) await f.complete("저장된 테스트 이름 선호를 삭제해 주세요");
  for (let i = 0; i < 4; i++) await f.complete("저장된 기억을 삭제해줘. 취소");
  for (let i = 0; i < 4; i++) await f.complete("저장된 기억을 삭제하지 마");
  for (const trigger of ["앞으로", "다음부터", "항상"]) for (let i = 0; i < 4; i++) await f.complete(`${trigger} 저장된 기억을 삭제하지 마`);
  assert.deepEqual(f.query("SELECT * FROM repeat_occurrences"), []);
  assert.equal(f.state.notices.length, 0);
  for (let i = 0; i < 3; i++) await f.complete("커밋 전 테스트 이름을 알려 주세요");
  assert.equal(f.state.notices.at(-1)?.kind, "memory-suggestion");
});

test("another host sharing the database and project cannot find or change this host's approved memories", async (t) => {
  const f = fixture(t);
  const project = { kind: "project", id: "project-a" };
  const owned = (serverId: string) => JSON.stringify({ verification: "native-question-response", context: { serverId } });
  const insert = (id: string, text: string, source: string) => f.write((db) => db.prepare("INSERT INTO memories VALUES (?, ?, 'project', 'project-a', ?, '')").run(id, text, source));
  insert("a", "Shared alpha rule", owned("host-a"));
  insert("edited", "Edited alpha rule", JSON.stringify({ verification: "settings-edit", original: owned("host-a") }));
  f.state.host = "host-b";
  assert.deepEqual(await f.forget("alpha"), { status: "no_match", matches: 0 });
  // Memories added in Settings record no host and stay shared by everyone in the project.
  await f.approve("Open alpha rule", false, project);
  assert.deepEqual(await f.forget("alpha"), { status: "suggested", matches: 1 });
  const { generation, request } = await f.view();
  assert.deepEqual(request.targets.map(({ text }) => text), ["Open alpha rule"]);
  // Even a request that already points at such a row, as an earlier version could create, is refused.
  f.write((db) => {
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    db.prepare("UPDATE memory_change_targets SET row_key = 'a', text_hash = ?, source_hash = ?").run(hash("Shared alpha rule"), hash(owned("host-a")));
  });
  assert.deepEqual((await f.view()).request.targets.map(({ available, text }) => [available, text]), [[false, ""]]);
  const remove = [{ position: 0, expectedText: "Shared alpha rule", expectedSourceHash: createHash("sha256").update(owned("host-a")).digest("hex") }];
  assert.deepEqual(await f.resolve({ action: "apply", generation, requestId: request.id, revision: request.revision, remove }), { status: "conflict" });
  f.state.host = "host-a";
  assert.equal((await f.forget("alpha")).matches, 3);
});

test("deleting a project style together with the host style behind it does not report the host style as returning", async (t) => {
  const f = fixture(t);
  f.save("존댓말로", host, "style");
  f.save("반말로", { kind: "project", id: "project-a" }, "style");
  await f.forget("말로");
  const { request } = await f.view();
  const at = (text: string) => request.targets.find((target) => target.text === text)!.position;
  assert.deepEqual((await f.view(request.id, [at("반말로")])).request.revealed, ["존댓말로"]);
  assert.deepEqual((await f.view(request.id, [0, 1])).request.revealed, []);
  assert.deepEqual(await f.apply([0, 1]), { status: "applied" });
});

test("deleting a workspace style shows the style of its project that takes effect again", async (t) => {
  const f = fixture(t);
  f.save("존댓말로", { kind: "project", id: "project-a" }, "style");
  f.save("반말로", { kind: "workspace", id: "workspace-a" }, "style");
  assert.equal((await f.forget("반말로")).matches, 1);
  assert.deepEqual((await f.view()).request.revealed, ["존댓말로"]);
  // The card still works when the workspace cannot be read, but then it cannot name the project's style.
  f.state.failWorkspace = true;
  assert.deepEqual((await f.view()).request.revealed, []);
  f.state.failWorkspace = false;
  assert.deepEqual(await f.apply([0]), { status: "applied", revealed: ["존댓말로"] });
});

test("a workspace that cannot be read names no returning style, unlike one without a project", async (t) => {
  const f = fixture(t);
  f.save("높임말로", host, "style");
  f.save("반말로", { kind: "project", id: "project-a" }, "style");
  f.save("존댓말로", { kind: "workspace", id: "workspace-a" }, "style");
  assert.equal((await f.forget("존댓말로")).matches, 1);
  assert.deepEqual((await f.view()).request.revealed, ["반말로"]);
  f.state.projectId = null;
  assert.deepEqual((await f.view()).request.revealed, ["높임말로"]);
  f.state.failWorkspace = true;
  assert.deepEqual((await f.view()).request.revealed, []);
  assert.deepEqual(await f.apply([0]), { status: "applied" });
});

test("a chat card is rejected when a memory was pinned or unpinned after the card was made", async (t) => {
  const f = fixture(t);
  await f.approve("Report alpha one");
  const pin = (pinned: boolean) => f.write((db) => { db.exec("DELETE FROM startup_pins"); if (pinned) db.exec("INSERT INTO startup_pins SELECT id FROM memories"); });
  for (const before of [false, true]) {
    pin(before);
    await f.forget("alpha");
    const { generation, request } = await f.view();
    assert.equal(request.targets[0]!.pinned, before);
    const input = { action: "apply", generation, requestId: request.id, revision: request.revision, ...selection(request, [0]) };
    pin(!before);
    assert.deepEqual((await f.view()).request.targets.map(({ available }) => available), [false]);
    assert.deepEqual(await f.resolve(input), { status: "conflict" });
    assert.deepEqual(f.texts("approved"), ["Report alpha one"]);
    if (!before) continue;
    // A memory that was pinned all along is deleted, because the card showed its pin.
    pin(before);
    assert.deepEqual(await f.resolve(input), { status: "applied", unpinned: true });
    assert.deepEqual(f.texts("approved"), []);
  }
});

test("a preview rejects a selection that the card cannot make", async (t) => {
  const f = fixture(t);
  f.save("Report alpha one");
  f.save("Report alpha two");
  await f.forget("alpha");
  const { request } = await f.view();
  for (const remove of [[0, 0], [2], [0, 1, 4]]) await assert.rejects(f.view(request.id, remove), /Invalid memory selection/, remove.join());
  await f.view(request.id, []);
  f.say("저장된 기억을 수정해줘");
  await f.call({ action: "revise", query: "alpha", text: "Report alpha three" });
  await assert.rejects(f.view(undefined, [0]), /Invalid memory selection/);
});

function service(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-change-"));
  const memory = new MemoryService();
  t.after(() => { memory.close(); rmSync(dir, { recursive: true, force: true }); });
  memory.configure(join(dir, "memory.sqlite"));
  const { generation } = memory.database()!;
  const now = Date.now();
  // Creates a cleanup proposal for memories given newest first. The first one is kept.
  function propose(kind: CleanupProposal["kind"], text: string, wanted: string[]) {
    const found = memory.cleanupRows(generation, "host-a", host, now);
    assert.ok(found.status === "ready");
    const targets = wanted.map((item) => found.rows.find((row) => row.text === item)!);
    assert.deepEqual(memory.saveCleanup(generation, "host-a", [{ kind, text, reason: "이유", targets }], now), { status: "saved", saved: 1 });
    const { request } = memory.getChangeRequest(memory.listCleanup("host-a", now, host).requestIds[0]!, "host-a", undefined, now);
    return request!;
  }
  const apply = (request: MemoryChangeView, remove: number[], update?: { position: number; text: string }) =>
    memory.resolveChange(memoryChangeResolve.input.parse({ action: "apply", generation, requestId: request.id, revision: request.revision, ...selection(request, remove, update) }), "host-a", now);
  const save = (text: string) => memory.saveAuto("host-a", host, "preference", text, normalized(text), "{}");
  const texts = (kind: "auto" | "approved" = "auto") => memory.search(kind, "").memories.map((item) => item.text);
  return { memory, generation, now, propose, apply, save, texts };
}

test("a merge changes every memory or none, and the kept one may take the wording of a deleted one", (t) => {
  const f = service(t);
  for (const text of ["Report test names", "Include test names", "Untouched"]) f.save(text);
  const request = f.propose("merge", "Report test names", ["Include test names", "Report test names"]);
  assert.deepEqual([request.targets.map(({ text }) => text), request.reason], [["Include test names", "Report test names"], "이유"]);
  assert.deepEqual(f.apply(request, [], { position: 0, text: "x" }), { status: "invalid" });
  assert.deepEqual(f.apply(request, [0, 1]), { status: "invalid" });
  // The deletion comes first, so each of these failures has something to undo.
  assert.deepEqual(f.apply(request, [1], { position: 0, text: "Untouched" }), { status: "duplicate" });
  assert.deepEqual(f.apply(request, [1], { position: 0, text: "password: hunter2" }), { status: "invalid" });
  const stale = { ...request, targets: request.targets.map((target) => target.position ? target : { ...target, sourceHash: "0" }) };
  assert.deepEqual(f.apply(stale, [1], { position: 0, text: "New wording" }), { status: "conflict" });
  assert.deepEqual(f.texts(), ["Untouched", "Include test names", "Report test names"]);
  assert.equal(f.memory.listCleanup("host-a", f.now, host).total, 1);
  assert.deepEqual(f.apply(request, [1], { position: 0, text: "Report test names" }), { status: "applied" });
  assert.deepEqual(f.texts(), ["Untouched", "Report test names"]);
  assert.equal(f.memory.listCleanup("host-a", f.now, host).total, 0);
});

test("a merge can only keep the memory the server chose", (t) => {
  const f = service(t);
  for (const text of ["Rule three", "Rule two", "Rule one"]) f.save(text);
  const request = f.propose("merge", "Combined", ["Rule one", "Rule two", "Rule three"]);
  for (const [remove, position] of [[[0, 2], 1], [[0, 1], 2], [[1], 0], [[1, 1], 0]] as [number[], number][]) {
    assert.deepEqual(f.apply(request, remove, { position, text: "Combined" }), { status: "invalid" }, JSON.stringify([remove, position]));
  }
  assert.equal(f.texts().length, 3);
  assert.deepEqual(f.apply(request, [1, 2], { position: 0, text: "Combined" }), { status: "applied" });
});

test("an approved memory cannot become a copy of another one, and surrounding spaces are not a change", (t) => {
  const f = service(t);
  const create = (text: string) => assert.equal(f.memory.createApproved(f.generation, host, text, false).status, "created");
  for (const text of ["Existing rule", "Old rule", "Older rule"]) create(text);
  const request = f.propose("merge", "Existing rule", ["Old rule", "Older rule"]);
  assert.deepEqual(f.apply(request, [1], { position: 0, text: " Existing rule " }), { status: "duplicate" });
  assert.equal(f.texts("approved").length, 3);
  assert.deepEqual(f.apply(request, [1], { position: 0, text: "Older rule" }), { status: "applied" });

  const { db } = f.memory.database()!;
  const source = JSON.stringify({ verification: "native-question-response", evidence: ["e"] });
  db.exec("INSERT INTO confirmations VALUES ('c', '{}')");
  db.prepare("INSERT INTO memories VALUES ('padded', '  Padded rule\n', 'host', 'host-a', ?, 'c')").run(source);
  db.exec("INSERT INTO startup_pins VALUES ('padded')");
  const padded = f.propose("merge", "Padded rule", ["  Padded rule\n", "Existing rule"]);
  assert.deepEqual(f.apply(padded, [1], { position: 0, text: "Padded rule" }), { status: "applied" });
  assert.deepEqual(f.memory.startupInstructions("host-a"), ["  Padded rule\n"]);
  assert.equal(db.prepare("SELECT source FROM memories WHERE id = 'padded'").get()?.source, source);
});

test("an overlap found after the deletions rolls them back, and its token works on the next try", (t) => {
  const f = service(t);
  f.memory.saveAuto("host-a", host, "style", "존댓말로", "존댓말로", "{}");
  f.save("Report test names");
  f.save("Include test names");
  const request = f.propose("contradiction", "반말로", ["Include test names", "Report test names"]);
  const first = f.apply(request, [1], { position: 0, text: "반말로" });
  assert.ok(first.status === "overlap");
  assert.equal(f.texts().length, 3);
  const accepted = { position: 0, text: "반말로", overlapToken: first.overlap.token };
  assert.deepEqual(f.apply(request, [1], accepted), { status: "applied" });
  assert.deepEqual(f.texts().sort(), ["반말로", "존댓말로"].sort());
});

test("keeping an approved memory's wording keeps its startup delivery, and changing it does not", (t) => {
  const f = service(t);
  const context = { agentId: "agent", serverId: "host-a", workspaceId: "w", projectId: "p", cwd: null, workspaceName: null };
  const source = { role: "user_message" as const, excerpt: "x", locator: { agentId: "agent", serverId: "host-a", projection: "projected" as const, epoch: "e", seqStart: 1, seqEnd: 1, hash: "h" } };
  for (const text of ["Old rule", "Older rule", "Pinned rule"]) {
    const candidate = { id: "a", text, scope: { kind: "host" as const, id: "host-a" } };
    const proposal = f.memory.propose(context, source, [candidate]);
    f.memory.confirm("agent", proposal.id, 1, text, [candidate], context, [{ candidateId: "a", requestId: "r", stage: "s", fingerprint: "f" }]);
  }
  const pinned = f.memory.search("approved", "Pinned").memories[0]!;
  assert.ok(pinned.kind === "approved");
  const pin = { generation: f.generation, id: pinned.id, expectedText: pinned.text, expectedSourceHash: pinned.sourceHash };
  assert.equal(f.memory.pin(pin, true).status, "pinned");
  const same = f.propose("merge", "Pinned rule", ["Pinned rule", "Older rule"]);
  assert.deepEqual(same.targets.map(({ leavesStartup }) => leavesStartup), [true, false]);
  assert.deepEqual(f.apply(same, [1], { position: 0, text: "Pinned rule" }), { status: "applied" });
  assert.deepEqual(f.memory.startupInstructions("host-a"), ["Pinned rule"]);
  const changed = f.propose("merge", "Combined rule", ["Pinned rule", "Old rule"]);
  assert.deepEqual(f.apply(changed, [1], { position: 0, text: "Combined rule" }), { status: "applied", unpinned: true });
  assert.deepEqual(f.memory.startupInstructions("host-a"), []);
  assert.deepEqual(f.texts("approved"), ["Combined rule"]);
});

type UiNode = { type: unknown; props: Record<string, unknown>; key?: string };
type UiCell = { value?: unknown; deps?: unknown[]; cleanup?: () => void; effect?: () => unknown };
type UiInstance = { cells: UiCell[]; alive: boolean };

// Runs the client components without React Native: enough of React to keep state, effects and unmounting real.
const ui = {
  current: undefined as { instance: UiInstance; next: number } | undefined,
  schedule: () => {},
  lateUpdates: 0,
  rpc: (_name: string): ((input: unknown) => Promise<unknown>) => { throw new Error("No RPC."); },
  cell(create: () => UiCell) {
    const at = this.current!;
    return at.instance.cells[at.next++] ??= create();
  },
};
Object.assign(globalThis, { paseoTestUi: ui });
const same = (a: unknown[] | undefined, b: unknown[] | undefined) => Boolean(a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i])));
Object.assign(ui, {
  useState(initial: unknown) {
    const { instance } = ui.current!;
    const cell = ui.cell(() => ({ value: typeof initial === "function" ? (initial as () => unknown)() : initial }));
    return [cell.value, (next: unknown) => {
      if (!instance.alive) { ui.lateUpdates++; return; }
      cell.value = typeof next === "function" ? (next as (value: unknown) => unknown)(cell.value) : next;
      ui.schedule();
    }];
  },
  useRef: (initial: unknown) => ui.cell(() => ({ value: { current: initial } })).value,
  useCallback(callback: unknown, deps: unknown[]) {
    const cell = ui.cell(() => ({}));
    if (!same(cell.deps, deps)) Object.assign(cell, { value: callback, deps });
    return cell.value;
  },
  useEffect(effect: () => unknown, deps: unknown[]) {
    const cell = ui.cell(() => ({}));
    if (!same(cell.deps, deps)) Object.assign(cell, { effect, deps });
  },
});
const stubs = new Map([
  ["react", "const ui = globalThis.paseoTestUi; export const { useState, useRef, useCallback, useEffect } = ui; export const isValidElement = (v) => Boolean(v?.type);" +
    " export const Children = { toArray: (v) => [v].flat(Infinity).filter((c) => c != null && typeof c !== 'boolean') };"],
  ["react/jsx-runtime", "export const Fragment = 'Fragment'; export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx;"],
  ["react-native", "export const View = 'View', Text = 'Text', Pressable = 'Pressable', TextInput = 'TextInput', ScrollView = 'ScrollView', Platform = { OS: 'web' }, AccessibilityInfo = {};"],
  ["@getpaseo/plugin/client", "const ui = globalThis.paseoTestUi; export const useRpc = ({ name }) => ui.rpc(name); export const usePaseo = () => ({});" +
    " export const useSettings = () => ({ status: 'ready', values: { english: false } });"],
  ["@getpaseo/plugin/client/ui", "export const Icon = 'Icon', ProviderIcon = 'ProviderIcon'; export const Modal = ({ open, children }) => open ? children : null; Modal.Content = ({ children }) => children;" +
    " export const FlatList = ({ data, renderItem }) => data.map((item) => renderItem({ item }));"],
]);
// The components are imported inside the tests, because a static import would run before these hooks exist.
registerHooks({
  resolve: (specifier, context, next) => stubs.has(specifier) ? { url: `stub:${specifier}`, format: "module", shortCircuit: true } : next(specifier, context),
  load(url, context, next) {
    if (url.startsWith("stub:")) return { format: "module", source: stubs.get(url.slice(5))!, shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"),
      { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

function mount(component: unknown, props: Record<string, unknown>) {
  const instances = new Map<string, UiInstance>();
  let tree: unknown;
  let dirty = false;
  let mounted = true;
  function expand(node: unknown, path: string, seen: Set<string>): unknown {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}/${(child as UiNode | null)?.key ?? i}`, seen));
    if (!node || typeof node !== "object") return node;
    const { type, props, key } = node as UiNode;
    if (typeof type !== "function") {
      const children = typeof props.children === "function" ? props.children({ pressed: false }) : props.children;
      return { type, props: { ...props, children: expand(children, `${path}>`, seen) } };
    }
    const id = `${path}:${type.name}:${key ?? ""}`;
    const instance = instances.get(id) ?? { cells: [], alive: true };
    instances.set(id, instance);
    seen.add(id);
    ui.current = { instance, next: 0 };
    return expand(type(props), id, seen);
  }
  function drop(id: string, instance: UiInstance) {
    for (const cell of instance.cells) cell.cleanup?.();
    instance.alive = false;
    instances.delete(id);
  }
  function render() {
    do {
      dirty = false;
      const seen = new Set<string>();
      tree = expand({ type: component, props }, "", seen);
      for (const [id, instance] of instances) if (!seen.has(id)) drop(id, instance);
      for (const { cells } of [...instances.values()]) for (const cell of cells) {
        if (!cell.effect) continue;
        cell.cleanup?.();
        const cleanup = cell.effect();
        Object.assign(cell, { effect: undefined, cleanup: typeof cleanup === "function" ? cleanup : undefined });
      }
    } while (dirty);
  }
  ui.schedule = () => { dirty = true; };
  ui.lateUpdates = 0;
  // Lets answered calls run, then renders what they changed.
  async function settle() {
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (mounted) render();
    }
  }
  const textOf = (node: unknown): string => Array.isArray(node) ? node.map(textOf).filter(Boolean).join(" ")
    : node && typeof node === "object" ? textOf((node as UiNode).props.children) : typeof node === "string" || typeof node === "number" ? String(node) : "";
  const text = () => textOf(tree);
  function find(label: string, node: unknown): Record<string, unknown> | undefined {
    if (Array.isArray(node)) { for (const child of node) { const found = find(label, child); if (found) return found; } return; }
    if (!node || typeof node !== "object") return;
    const { type, props } = node as UiNode;
    return type === "Pressable" && (props.accessibilityLabel ?? textOf(node)) === label ? props : find(label, props.children);
  }
  const button = (label: string) => find(label, tree) ?? assert.fail(`${label} not found in: ${text()}`);
  render();
  return {
    settle, text, disabled: (label: string) => Boolean(button(label).disabled),
    async press(label: string) {
      const { disabled, onPress } = button(label);
      assert.ok(!disabled, `${label} is disabled`);
      (onPress as () => void)();
      await settle();
    },
    unmount() { mounted = false; for (const [id, instance] of instances) drop(id, instance); },
  };
}

// Every call waits until the test answers it, in any order.
function pendingRpc() {
  const calls: { name: string; input: Record<string, any>; answer: (value: unknown) => void; fail: (error: Error) => void }[] = [];
  const functions = new Map<string, (input: unknown) => Promise<unknown>>();
  ui.rpc = (name) => {
    const known = functions.get(name) ?? ((input) => new Promise((answer, fail) => { calls.push({ name, input: input as Record<string, any>, answer, fail }); }));
    functions.set(name, known);
    return known;
  };
  const take = (name: string, check: (input: Record<string, any>) => boolean = () => true) => {
    const index = calls.findIndex((call) => call.name === name && check(call.input));
    assert.ok(index >= 0, `${name} was not called: ${JSON.stringify(calls)}`);
    return calls.splice(index, 1)[0]!;
  };
  return { calls, take };
}

const colors = new Proxy({}, { get: () => "#000" });
const requestId = randomUUID();

function cardView(targets: number, revealed: string[] = [], scope = host) {
  return { generation: "g", request: { id: requestId, revision: 1, origin: "chat", kind: "forget", status: "pending", proposedText: "", reason: "", revealed,
    targets: Array.from({ length: targets }, (_, position) => ({ position, collection: "auto", available: true, text: `기억 ${position}`, sourceHash: "h", scope, category: "preference", pinned: false, leavesStartup: false })) } };
}

test("a card cannot be confirmed before its preview arrives, and late previews change nothing", async () => {
  const { MemoryChangeCard } = await import("../client/memory-change.tsx");
  const rpc = pendingRpc();
  const results: { text: string }[] = [];
  const card = mount(MemoryChangeCard, { theme: { colors }, compact: false, requestId, onChanged: (result: { text: string }) => results.push(result) });
  rpc.take("memory.change").answer(cardView(3));
  await card.settle();
  assert.equal(card.disabled("삭제"), true);
  await card.press("기억 0");
  await card.press("기억 1");
  assert.equal(card.disabled("삭제"), true);
  const first = rpc.take("memory.change", ({ remove }) => remove.length === 1);
  rpc.take("memory.change", ({ remove }) => remove.length === 2).answer(cardView(3, ["둘째 미리보기"]));
  await card.settle();
  first.answer(cardView(3, ["첫째 미리보기"]));
  await card.settle();
  assert.match(card.text(), /둘째 미리보기/);
  assert.doesNotMatch(card.text(), /첫째 미리보기/);
  assert.equal(card.disabled("삭제"), false);

  // A failed preview keeps the card locked until it is loaded again.
  await card.press("기억 2");
  rpc.take("memory.change").fail(new Error("offline"));
  await card.settle();
  assert.equal(card.disabled("삭제"), true);
  await card.press("다시 불러오기");
  const late = rpc.take("memory.change", ({ remove }) => remove.length === 3);
  await card.press("그대로 유지");
  rpc.take("memory.change.resolve", ({ action }) => action === "dismiss").answer({ status: "dismissed" });
  await card.settle();
  late.answer(cardView(3, ["늦은 미리보기"]));
  await card.settle();
  assert.doesNotMatch(card.text(), /늦은 미리보기|기억 0/);
  assert.deepEqual(results.map(({ text }) => text), ["그대로 유지."]);

  const closed = mount(MemoryChangeCard, { theme: { colors }, compact: false, requestId });
  const unanswered = rpc.take("memory.change");
  closed.unmount();
  unanswered.answer(cardView(1));
  await closed.settle();
  assert.equal(ui.lateUpdates, 0);
});

test("an approval that is answered after another project was chosen leaves the new list alone", async () => {
  const { MemoryCleanupSection } = await import("../client/memory-cleanup.tsx");
  const rpc = pendingRpc();
  let changed = 0;
  const projects = [{ id: "prj-a", name: "프로젝트 A" }, { id: "prj-b", name: "프로젝트 B" }];
  const section = mount(MemoryCleanupSection, { theme: { colors }, compact: false, language: "ko", projects, workspaces: [], onChanged: () => { changed++; } });
  const status = async () => { rpc.take("memory.cleanup").answer({ state: "idle" }); await section.settle(); };
  rpc.take("memory.management-settings").answer({ chatEdits: false, cleanup: true });
  await section.settle();
  await status();
  await section.press("프로젝트");
  await status();
  await section.press("대상: 선택해 주세요");
  await section.press("프로젝트 A prj-a");
  await status();
  rpc.take("memory.cleanup.list", ({ scope }) => scope.id === "prj-a").answer({ generation: "g", total: 1, requestIds: [requestId], others: [] });
  await section.settle();
  rpc.take("memory.change").answer(cardView(1, [], { kind: "project", id: "prj-a" }));
  await section.settle();
  await section.press("삭제");
  const approval = rpc.take("memory.change.resolve");

  await section.press("대상: 프로젝트 A");
  await section.press("프로젝트 B prj-b");
  await status();
  rpc.take("memory.cleanup.list", ({ scope }) => scope.id === "prj-b").answer({ generation: "g", total: 7, requestIds: [], others: [] });
  await section.settle();
  const waiting = rpc.calls.filter(({ name }) => name === "memory.cleanup.list").length;
  approval.answer({ status: "applied" });
  await section.settle();
  assert.equal(rpc.calls.filter(({ name }) => name === "memory.cleanup.list").length, waiting);
  assert.equal(changed, 0);
  assert.match(section.text(), /7개/);
  assert.doesNotMatch(section.text(), /변경 완료/);
  assert.equal(ui.lateUpdates, 0);
  section.unmount();
});

test("the cleanup list follows the chosen scope, ignores late answers and reloads after a card is handled", async () => {
  const { MemoryCleanupSection } = await import("../client/memory-cleanup.tsx");
  const rpc = pendingRpc();
  let changed = 0;
  const section = mount(MemoryCleanupSection, { theme: { colors }, compact: false, language: "ko", projects: [{ id: "prj-1", name: "첫 프로젝트" }], workspaces: [], onChanged: () => { changed++; } });
  const project = { kind: "project", id: "prj-1" };
  const others = [{ scope: project, count: 2 }];
  rpc.take("memory.management-settings").answer({ chatEdits: false, cleanup: true });
  await section.settle();
  rpc.take("memory.cleanup").answer({ state: "idle" });
  await section.settle();
  const hostList = rpc.take("memory.cleanup.list", ({ scope }) => scope.kind === "host");
  await section.press("프로젝트");
  rpc.take("memory.cleanup").answer({ state: "idle" });
  await section.settle();
  rpc.take("memory.cleanup.list").answer({ generation: "g", total: 0, requestIds: [], others });
  await section.settle();
  assert.match(section.text(), /다른 범위에서 기다리는 제안: 프로젝트 · 첫 프로젝트 2개/);
  hostList.answer({ generation: "g", total: 9, requestIds: [], others: [] });
  await section.settle();
  assert.doesNotMatch(section.text(), /9개/);
  assert.equal(section.disabled("정리 시작"), true);

  await section.press("대상: 선택해 주세요");
  await section.press("첫 프로젝트 prj-1");
  rpc.take("memory.cleanup").answer({ state: "idle" });
  await section.settle();
  rpc.take("memory.cleanup.list", ({ scope }) => scope.id === "prj-1").answer({ generation: "g", total: 1, requestIds: [requestId], others: [] });
  await section.settle();
  rpc.take("memory.change").answer(cardView(1, [], project));
  await section.settle();
  assert.match(section.text(), /프로젝트 · 첫 프로젝트 \(prj-1\)/);
  await section.press("삭제");
  rpc.take("memory.change.resolve").answer({ status: "applied" });
  await section.settle();
  assert.equal(changed, 1);
  rpc.take("memory.cleanup.list").answer({ generation: "g", total: 0, requestIds: [], others: [] });
  await section.settle();
  assert.match(section.text(), /변경 완료\..*이 범위에는 확인을 기다리는 제안이 없습니다/s);
  assert.doesNotMatch(section.text(), /기억 0/);
  const unanswered = (await section.press("새로고침"), rpc.take("memory.cleanup.list"));
  section.unmount();
  unanswered.answer({ generation: "g", total: 1, requestIds: [], others: [] });
  await section.settle();
  assert.equal(ui.lateUpdates, 0);
});
