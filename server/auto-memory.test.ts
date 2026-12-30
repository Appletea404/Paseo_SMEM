import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { contributeMemory } from "../index.server.ts";
import { autoLookupInput, autoMemorySaved, defaultStyleRules, memoryEdit, memorySearch, memorySuggestion, memorySuggestionItem, memorySuggestionResolve, styleSettings, type StyleRules } from "../shared/contracts.ts";
import { RECAP_REQUEST_PREFIX } from "../shared/recaps.ts";

const scratch = tmpdir();
const preference = "Include the exact failing test name in failure reports.";
const procedure = "Verify the regression suite with `npm test`.";
const approvals = ["memory_propose", "memory_lookup"];

function harness(configPath: string) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const hooks: Record<string, (...args: any[]) => any> = {};
  const server = {
    addHook: (name: string, fn: (...args: any[]) => any) => { hooks[name] = fn; },
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  return { handlers, hooks, cleanup: contributeMemory(server, configPath) };
}

function interaction(provider = "codex") {
  const agent = { id: "agent-a", provider, workspaceId: "workspace-a", parentAgentId: null as string | null, cwd: scratch, title: null, labels: {} as Record<string, string>, activeTurn: { turnId: "turn-a" }, background: false, internal: false };
  const message = { type: "user_message", text: `For future work, ${preference}`, clientMessageId: "client-a" };
  function entry(item: AgentTimelineItem, seqStart: number, turnId = agent.activeTurn.turnId) {
    return { item, turnId, seqStart, seqEnd: seqStart, provider: agent.provider };
  }
  const page = { agentId: agent.id, projection: "projected", epoch: "epoch-a", endCursor: { epoch: "epoch-a", seq: 1 }, staleCursor: false, entries: [entry({ ...message, type: "user_message" }, 1)] };
  const notices: Omit<Extract<AgentTimelineItem, { type: "plugin" }>, "pluginId">[] = [];
  const handle = { id: agent.id, cwd: agent.cwd, workspaceId: agent.workspaceId, address: { serverId: "host-a" }, current: () => agent, refresh: async () => ({ agent }), timeline: { refetch: async (options: object) => {
    assert.deepEqual(options, { projection: "canonical", direction: "tail", limit: 48 });
    return { ...page, agent };
  }, append: async (item: (typeof notices)[number]) => {
    notices.push(item);
    return { seq: notices.length, epoch: page.epoch };
  } } };
  const workspace = { projectId: "project-a" as string | null };
  const paseo = { agents: { ref: (id: string) => { assert.equal(id, agent.id); return handle; } }, workspaces: { ref: () => ({ refresh: async () => workspace }) } };
  const request = { ...agent, agentId: agent.id, reason: "create", purpose: "interactive", tools: [], appendSystemPrompt: ["existing instructions"] };
  const environment = { paseo, agent, signal: new AbortController().signal };
  const setUser = (text: string, seq = 1) => { page.entries = [entry({ ...message, type: "user_message", text }, seq)]; };
  return { request, environment, agent, page, handle, workspace, entry, setUser, notices };
}

test("an explicit lasting preference can be confirmed on a card and retrieved by the same project", async () => {
  const dir = mkdtempSync(join(scratch, "paseo-smem-auto-"));
  const { handlers, hooks, cleanup } = harness(join(dir, "settings.json"));
  try {
    const { request, environment, notices } = interaction();
    assert.equal(typeof handlers["memory.auto-settings"], "function");
    assert.deepEqual(handlers["memory.auto-settings"]!({}), { learn: false, use: false });
    handlers["memory.database"]!({ path: join(dir, "memory.sqlite") });
    handlers["memory.auto-settings"]!({ learn: true, use: true });
    const opened = await hooks["agent.open.before"]!({ request }, environment);
    const learn = opened.tools.find((tool: { name: string }) => tool.name === "memory_auto_learn");
    const lookup = opened.tools.find((tool: { name: string }) => tool.name === "memory_auto_lookup");
    assert.equal((await learn.execute({ kind: "preference", text: preference }, environment)).structuredContent.status, "suggested");
    assert.deepEqual((await lookup.execute({ query: "failing test" }, environment)).structuredContent.memories, []);
    const posted = notices.at(-1);
    assert.equal(posted?.kind, memorySuggestionItem.kind);
    const input = memorySuggestionItem.schema.parse(posted?.data);
    const { generation, suggestion } = memorySuggestion.output.parse(handlers["memory.suggestion"]!(input));
    assert.ok(generation && suggestion?.status === "pending");
    assert.equal(suggestion.origin, "directive");
    assert.equal(suggestion.styleReview, undefined);
    assert.equal(memorySuggestionResolve.output.parse(handlers["memory.suggestion.resolve"]!(memorySuggestionResolve.input.parse({
      ...input, generation, revision: suggestion.revision, action: "save", text: suggestion.text, scope: suggestion.requestedScope ?? "host",
    }))).status, "saved");
    assert.deepEqual((await lookup.execute({ query: "failing test" }, environment)).structuredContent.memories.map((row: { text: string }) => row.text), [preference]);
  } finally { await cleanup?.(); rmSync(dir, { recursive: true, force: true }); }
});

async function fixture(t: TestContext, settings: { learn: boolean; use: boolean } = { learn: true, use: true }) {
  const dir = mkdtempSync(join(scratch, "paseo-smem-auto-"));
  const configPath = join(dir, "settings.json");
  const databasePath = join(dir, "memory.sqlite");
  const service = harness(configPath);
  t.after(async () => { await service.cleanup?.(); rmSync(dir, { recursive: true, force: true }); });
  service.handlers["memory.database"]!({ path: databasePath });
  service.handlers["memory.auto-settings"]!(settings);
  const session = interaction();
  async function complete(text: string, turnId: string) {
    session.agent.activeTurn = { turnId };
    session.setUser(text);
    Object.assign(session.agent, { activeTurn: null });
    await service.hooks["agent.turn.after"]!({ agent: session.agent, turnId, outcome: { kind: "completed" } }, session.environment);
  }
  function rules(changes?: Partial<StyleRules>) {
    const settings = service.handlers["memory.style-settings"]!;
    const { rules: current } = styleSettings.output.parse(settings({}));
    if (!changes) return current;
    const result = styleSettings.output.parse(settings(styleSettings.input.parse({ expected: current, rules: { ...current, ...changes } })));
    assert.equal(result.conflict, false);
    return result.rules;
  }
  const list = (kind = "style") => service.handlers["memory.search"]!({ kind, query: "" });
  function card(index = -1, targetNotices = session.notices) {
    const item = targetNotices.at(index);
    assert.equal(item?.kind, memorySuggestionItem.kind);
    const input = memorySuggestionItem.schema.parse(item?.data);
    const { generation, suggestion } = memorySuggestion.output.parse(service.handlers["memory.suggestion"]!(input));
    assert.ok(generation && suggestion);
    const target = { ...input, generation, revision: suggestion.revision };
    function resolve(action: "save" | "dismiss" | "mute" = "save", changes: object = {}) {
      const data = memorySuggestionResolve.input.parse(action === "save" ? {
        ...target, action, text: suggestion!.text, scope: suggestion!.requestedScope ?? "host",
        ...(suggestion!.overlap ? { overlapToken: suggestion!.overlap.token } : {}), ...changes,
      } : { ...target, action });
      return memorySuggestionResolve.output.parse(service.handlers["memory.suggestion.resolve"]!(data));
    }
    return { suggestion, resolve };
  }
  function review() {
    const { suggestion, resolve } = card();
    assert.ok(suggestion.status === "pending" && suggestion.overlap);
    return { suggestion, choose: (action: "save" | "dismiss" = "save", changes: object = {}) => resolve(action, changes) };
  }
  const open = () => service.hooks["agent.open.before"]!({ request: session.request }, session.environment);
  const { tools }: { tools: AgentToolDefinition[] } = await open();
  async function call(name: string, input: object) {
    const tool = tools.find((candidate) => candidate.name === name)!;
    const result = await tool.execute(tool.input.parse(input), session.environment as unknown as Parameters<AgentToolDefinition["execute"]>[1]);
    return result.structuredContent;
  }
  return { ...service, ...session, open, configPath, databasePath, complete, rules, list, call, card, review,
    learn: async (text = preference, kind = "preference", suggest?: true) => (await call("memory_auto_learn", suggest ? { text, kind, suggest } : { text, kind }) as { status: string }).status,
    lookup: async (query = "failing test") => (await call("memory_auto_lookup", { query }) as { memories: { text: string; scope: string }[] }).memories,
  };
}

const ending = "말끝에 일지도? 란 어미를 붙여봐";
const directiveWithEnding = `앞으로는 ${ending}`;
const newEnding = "말끝에 레후 란 단어 붙여봐";
const capabilities = { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false };

test("a new ending waits for a choice and keeping the original does not store the proposal", async (t) => {
  const f = await fixture(t);
  await f.complete(directiveWithEnding, "initial");
  await f.complete(`앞으로 ${newEnding}`, "candidate");
  assert.equal(f.list().total, 1);
  assert.equal(f.notices.length, 2);
  const { suggestion, choose } = f.review();
  assert.equal(suggestion.text, newEnding);
  assert.equal(suggestion.requestedScope, "host");
  assert.deepEqual(suggestion.overlap?.existing, [{ text: ending, scope: "host", groups: ["ending"] }]);
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /"일지도\?"/);
  assert.doesNotMatch((await f.open()).appendSystemPrompt.join("\n"), /레후/);
  assert.equal(choose("save", { overlapToken: undefined }).status, "overlap");
  assert.equal(f.list().total, 1);
  assert.deepEqual(choose("dismiss"), { status: "dismissed" });
  assert.deepEqual(choose(), { status: "conflict" });
  assert.equal(f.list().total, 1);
  await f.complete(`앞으로 ${newEnding}`, "candidate");
  assert.equal(f.notices.length, 2);
  await f.complete(`앞으로 ${newEnding}`, "new-request");
  assert.deepEqual(f.review().choose(), { status: "saved" });
  assert.equal(f.list().total, 2);
});

test("the tool and after-turn hook produce one comparison and no unconfirmed style", async (t) => {
  const f = await fixture(t);
  await f.complete(directiveWithEnding, "initial");
  f.agent.activeTurn = { turnId: "change" };
  f.setUser(`앞으로 ${newEnding}`);
  assert.equal(await f.learn(newEnding), "suggested");
  await f.complete(`앞으로 ${newEnding}`, "change");
  assert.equal(f.notices.length, 2);
  assert.equal(f.list().total, 1);
  const review = f.review();
  assert.equal(review.choose().status, "saved");
  assert.equal(review.choose().status, "conflict");
  assert.equal(f.notices.filter(item => item.kind === "auto-memory-saved").length, 1);
});

test("a stale card cannot replace a different style or silently approve an edited draft", async (t) => {
  const f = await fixture(t);
  await f.complete("앞으로 한국어로 답해줘", "initial");
  await f.complete("앞으로 영어로 답해줘", "first-change");
  const first = f.review();
  assert.deepEqual(first.suggestion.overlap?.existing[0]?.groups, ["language"]);
  const edited = first.choose("save", { text: "영어로 짧게 답해줘" });
  assert.equal(edited.status, "overlap");
  assert.notEqual(edited.overlap?.token, first.suggestion.overlap?.token);
  await f.complete("앞으로 영어로 존댓말로 답해줘", "other-change");
  assert.equal(f.review().choose().status, "saved");
  const stale = first.choose();
  assert.equal(stale.status, "overlap");
  assert.equal(stale.overlap?.existing[0]?.text, "영어로 존댓말로 답해줘");
  assert.equal(f.list().total, 2);
  assert.equal(first.choose("save", { overlapToken: stale.overlap?.token }).status, "saved");
  assert.doesNotMatch((await f.open()).appendSystemPrompt.join("\n"), /한국어로|존댓말로/);
  assert.equal(f.list().memories[1].previousStyle, true);
});

test("new speech, language, length, tone, format and ordering choices replace only overlapping styles", async (t) => {
  const f = await fixture(t);
  const cases = [
    ["존댓말로", "반말로", "speech"], ["한국어로", "영어로", "language"], ["세 줄 이내로", "한 줄로", "length"],
    ["정중하게", "친절하게", "tone"], ["표로", "목록으로", "format"], ["결론부터", "단계별로", "order"],
  ] as const;
  for (const [old, next, group] of cases) {
    await f.complete(`앞으로 ${old}`, old);
    await f.complete(`앞으로 ${next}`, next);
    const review = f.review();
    assert.deepEqual(review.suggestion.overlap?.existing, [{ text: old, scope: "host", groups: [group] }]);
    assert.equal(review.choose().status, "saved");
  }
  f.agent.activeTurn = { turnId: "lookup" };
  f.setUser("스타일 확인");
  for (const [old, next] of cases) {
    assert.deepEqual(await f.lookup(old), []);
    assert.equal((await f.lookup(next))[0]?.text, next);
  }
  await f.complete("앞으로 한국어로 존댓말로 답해줘", "mixed");
  const combined = f.review().suggestion.overlap?.existing;
  assert.deepEqual(combined?.map(item => item.text).sort(), ["반말로", "영어로"].sort());
});

test("the card compares an inherited style locally and does not overwrite a host default", async (t) => {
  const f = await fixture(t);
  await f.complete(`앞으로 모든 프로젝트에서 ${ending}`, "host");
  await f.complete(`앞으로 이 프로젝트에서만 ${newEnding}`, "local");
  const change = f.review();
  assert.equal(change.suggestion.requestedScope, "local");
  assert.equal(change.suggestion.overlap?.existing[0]?.scope, "host");
  assert.equal(change.choose("save", { scope: "host" }).status, "overlap");
  assert.equal(change.choose().status, "saved");
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /레후/);
  f.workspace.projectId = "project-b";
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /일지도/);
  await f.complete(`앞으로 모든 프로젝트에서 ${newEnding}`, "all");
  const common = f.review();
  assert.equal(common.suggestion.requestedScope, "host");
  assert.equal(common.choose().status, "saved");
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /레후/);
});

test("a reviewed style can be proposed again by fresh repetition after a different choice", async (t) => {
  const f = await fixture(t);
  f.rules({ threshold: 2 });
  await f.complete(directiveWithEnding, "a");
  await f.complete(`앞으로 ${newEnding}`, "b");
  assert.equal(f.review().choose().status, "saved");
  await f.complete(directiveWithEnding, "back");
  assert.equal(f.review().choose().status, "saved");
  await f.complete(newEnding, "repeat-one");
  await f.complete(newEnding, "repeat-two");
  assert.equal(f.notices.length, 4);
  assert.equal(f.review().choose().status, "saved");
  assert.equal(f.list().total, 2);
});

test("a provider switch picks up the exact current ending on every interactive open without calling a tool", async (t) => {
  const f = await fixture(t);
  f.agent.provider = f.request.provider = "antigravity";
  await f.complete(directiveWithEnding, "first");
  await f.complete(`앞으로 ${newEnding}`, "change");
  assert.equal(f.review().choose().status, "saved");
  for (const provider of ["codex", "claude", "omp", "antigravity"]) {
    const next = interaction(provider);
    next.agent.id = next.handle.id = next.page.agentId = next.request.agentId = "next";
    for (const reason of ["create", "resume", "refresh", "import"]) {
      const request = { ...next.request, capabilities, reason };
      const opened = await f.hooks["agent.open.before"]!({ request }, next.environment);
      const prompt = opened.appendSystemPrompt.join("\n");
      assert.equal(opened.appendSystemPrompt[0], "existing instructions");
      assert.ok(prompt.includes(newEnding), `${provider} ${reason}`);
      assert.match(prompt, /"레후"/);
      assert.doesNotMatch(prompt, /일지도/);
      assert.ok(opened.tools.some((tool: AgentToolDefinition) => tool.name === "memory_auto_lookup"));
    }
    assert.deepEqual(next.request.appendSystemPrompt, ["existing instructions"]);
  }
});

test("style delivery follows provider capabilities, session opt-outs and the reuse setting", async (t) => {
  const f = await fixture(t);
  await f.complete(directiveWithEnding, "style");
  const open = (changes: object, caps: object = {}) => f.hooks["agent.open.before"]!({
    request: { ...f.request, reason: "resume", ...changes, capabilities: { ...capabilities, ...caps } },
  }, f.environment);
  const names = (opened: { tools: AgentToolDefinition[] }) => opened.tools.map((tool) => tool.name);
  const promptOnly = await open({ workspaceId: null }, { tools: false });
  assert.match(promptOnly.appendSystemPrompt.join("\n"), /"일지도\?"/);
  assert.deepEqual(names(promptOnly), []);
  assert.doesNotMatch(promptOnly.appendSystemPrompt.join("\n"), /memory_auto_learn|memory_auto_lookup/);
  const toolOnly = await open({}, { appendSystemPrompt: false });
  assert.deepEqual(toolOnly.appendSystemPrompt, ["existing instructions"]);
  assert.ok(names(toolOnly).includes("memory_auto_lookup"));
  const restricted = await open({}, { disabledTools: ["memory_auto_lookup", "memory_auto_learn"] });
  assert.deepEqual(names(restricted), approvals);
  assert.doesNotMatch(restricted.appendSystemPrompt.join("\n"), /memory_auto_learn|memory_auto_lookup/);
  assert.match(restricted.appendSystemPrompt.join("\n"), /일지도/);
  const other = await open({ provider: "another-provider" });
  assert.deepEqual(names(other), approvals);
  assert.match(other.appendSystemPrompt.join("\n"), /일지도/);
  for (const excluded of [{ purpose: "history" }, { parentAgentId: "child" }, { background: true }, { internal: true },
    { labels: { "smem-auto": "off" } }, { labels: { "paseo.schedule-run": "run" } }]) {
    assert.deepEqual((await open(excluded)).appendSystemPrompt, ["existing instructions"]);
    assert.deepEqual((await open({ provider: "another-provider", ...excluded })).appendSystemPrompt, ["existing instructions"]);
  }
  f.handlers["memory.auto-settings"]!({ use: false });
  assert.doesNotMatch((await open({})).appendSystemPrompt.join("\n"), /일지도/);
  assert.deepEqual((await open({ provider: "another-provider" })).appendSystemPrompt, ["existing instructions"]);
});

test("an open that loses its workspace or reuse permission while loading does not expose styles", async (t) => {
  const f = await fixture(t);
  await f.complete(directiveWithEnding, "style");
  const request = { ...f.request, capabilities, reason: "refresh" };
  for (const action of ["move", "opt-out", "disabled", "error"]) {
    f.agent.workspaceId = request.workspaceId;
    f.agent.labels = {};
    f.handlers["memory.auto-settings"]!({ use: true });
    f.environment.paseo.workspaces.ref = () => ({ refresh: async () => {
      if (action === "move") f.agent.workspaceId = "different";
      if (action === "opt-out") f.agent.labels = { "smem-auto": "off" };
      if (action === "disabled") f.handlers["memory.auto-settings"]!({ use: false });
      if (action === "error") throw new Error("Workspace unavailable");
      return f.workspace;
    } });
    const opened = await f.hooks["agent.open.before"]!({ request }, f.environment);
    assert.doesNotMatch(opened.appendSystemPrompt.join("\n"), /일지도/, action);
    assert.equal(opened.appendSystemPrompt[0], "existing instructions");
  }
});

test("the most recent ending wins, including when the user switches back to a previous ending", async (t) => {
  const f = await fixture(t);
  const prompt = async () => (await f.open()).appendSystemPrompt.join("\n");
  await f.complete("앞으로는 문장 끝에 '일지도?'를 넣어 주세요", "first");
  await f.complete("앞으로 존댓말로", "tone");
  await f.complete(`앞으로 ${newEnding}`, "change");
  assert.equal(f.list().total, 2);
  assert.equal(f.review().choose().status, "saved");
  assert.equal(f.list().total, 3);
  assert.match(await prompt(), /레후/);
  assert.match(await prompt(), /존댓말/);
  assert.doesNotMatch(await prompt(), /일지도/);
  f.agent.activeTurn = { turnId: "check" };
  f.setUser("말끝 설정 확인");
  assert.deepEqual((await f.lookup("말끝")).map((row) => row.text), [newEnding]);
  assert.deepEqual(await f.lookup("일지도"), []);
  await f.complete("앞으로 말 끝에 '레후'라는 단어를 붙여 주세요.", "same");
  assert.equal(f.notices.length, 3);
  await f.complete(directiveWithEnding, "restore");
  assert.match(await prompt(), /레후/);
  assert.equal(f.review().choose().status, "saved");
  assert.match(await prompt(), /일지도\?/);
  assert.doesNotMatch(await prompt(), /레후/);
  assert.equal(f.list().total, 3);
  assert.equal(f.notices.length, 4);
});

test("the legacy preference is picked up without rewriting the original database rows", async (t) => {
  const f = await fixture(t);
  const db = new DatabaseSync(f.databasePath);
  try {
    const insert = db.prepare("INSERT INTO auto_memories VALUES ('host-a', 'project', 'project-a', ?, ?, ?, 'legacy')");
    insert.run("style", ending, ending);
    insert.run("preference", newEnding, newEnding);
    const before = db.prepare("SELECT rowid, * FROM auto_memories").all();
    const prompt = (await f.open()).appendSystemPrompt.join("\n");
    assert.match(prompt, /레후/);
    assert.doesNotMatch(prompt, /일지도/);
    assert.equal(f.list().total, 2);
    assert.equal((await f.lookup("레후"))[0]?.text, newEnding);
    assert.deepEqual(await f.lookup("일지도"), []);
    assert.deepEqual(db.prepare("SELECT rowid, * FROM auto_memories").all(), before);
  } finally { db.close(); }
});

test("the style list can restore a filtered-out earlier ending and deletion falls back to the remaining one", async (t) => {
  const f = await fixture(t);
  await f.complete(directiveWithEnding, "first");
  await f.complete(`앞으로 ${newEnding}`, "second");
  assert.equal(f.review().choose().status, "saved");
  function find(query: string, latest: boolean) {
    const result = memorySearch.output.parse(f.handlers["memory.search"]!({ kind: "style", query, limit: 1 }));
    const item = result.memories[0];
    assert.ok(item?.kind === "auto");
    assert.equal(item.latestEnding, latest);
    assert.equal(item.edited, false);
    return { kind: "auto", generation: result.generation, rowid: item.rowid, hostId: item.hostId,
      scope: item.scope, expectedText: item.text, expectedSourceHash: item.sourceHash };
  }
  find("레후", true);
  const previous = find("일지도", false);
  const restore = memoryEdit.input.parse({ ...previous, text: previous.expectedText });
  const preview = memoryEdit.output.parse(f.handlers["memory.edit"]!(restore));
  assert.equal(preview.status, "overlap");
  assert.equal(preview.overlap?.existing[0]?.text, newEnding);
  find("레후", true);
  const confirmed = memoryEdit.input.parse({ ...restore, overlapToken: preview.overlap?.token });
  assert.deepEqual(f.handlers["memory.edit"]!(confirmed), { status: "updated" });
  assert.deepEqual(f.handlers["memory.edit"]!(restore), { status: "not_found" });
  f.handlers["memory.database"]!({ path: f.databasePath });
  const current = find("일지도", true);
  find("레후", false);
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /일지도\?/);
  assert.deepEqual(f.handlers["memory.delete"]!(current), { status: "deleted" });
  find("레후", true);
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /레후/);
});

test("confirmed edits keep both wordings available and changing back reuses the earlier row", async (t) => {
  const f = await fixture(t);
  await f.complete(directiveWithEnding, "original");
  const edit = (text: string) => {
    const { generation, memories } = memorySearch.output.parse(f.list());
    const current = memories[0];
    assert.ok(current?.kind === "auto" && current.latestEnding);
    const target = { generation, kind: current.kind, rowid: current.rowid, hostId: current.hostId, scope: current.scope,
      expectedText: current.text, expectedSourceHash: current.sourceHash, text };
    const submit = (overlapToken?: string) => memoryEdit.output.parse(f.handlers["memory.edit"]!(memoryEdit.input.parse({ ...target, overlapToken })));
    const preview = submit();
    assert.equal(preview.status, "overlap");
    assert.equal(preview.overlap?.existing[0]?.text, current.text);
    assert.equal(f.list().memories[0].text, current.text);
    return () => submit(preview.overlap?.token);
  };
  const finish = edit(newEnding);
  assert.equal(finish().status, "updated");
  assert.equal(f.list().total, 2);
  assert.equal(f.list().memories[1].latestEnding, false);
  assert.equal(finish().status, "conflict");
  assert.equal(edit(ending)().status, "updated");
  assert.equal(f.list().total, 2);
  assert.equal(f.list().memories[0].text, ending);
  assert.equal(f.list().memories[1].text, newEnding);
  assert.doesNotMatch((await f.open()).appendSystemPrompt.join("\n"), /레후/);
});

test("a replay of an earlier save cannot revert a later ending, but fresh repeated requests can", async (t) => {
  const f = await fixture(t);
  f.rules({ threshold: 2 });
  await f.complete(directiveWithEnding, "first");
  await f.complete(`앞으로 ${newEnding}`, "second");
  assert.equal(f.review().choose().status, "saved");
  await f.complete(directiveWithEnding, "first");
  assert.equal(f.notices.length, 2);
  await f.complete(ending, "again-1");
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /레후/);
  await f.complete("문장 끝에 ‘일지도?’라는 단어를 붙여 주세요", "again-2");
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /레후/);
  assert.equal(f.review().choose().status, "saved");
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /일지도\?/);
  assert.equal(f.list().total, 2);
  assert.equal(f.notices.length, 3);
});

test("an explicit local ending overrides even a newer host default without changing another project", async (t) => {
  const f = await fixture(t);
  await f.complete(`앞으로 이 프로젝트에서만 ${ending}`, "local");
  await f.complete(`앞으로 모든 프로젝트에서 ${newEnding}`, "common");
  const prompt = async () => (await f.open()).appendSystemPrompt.join("\n");
  assert.match(await prompt(), /일지도\?/);
  assert.doesNotMatch(await prompt(), /레후/);
  f.workspace.projectId = "project-b";
  assert.doesNotMatch(await prompt(), /일지도/);
  assert.match(await prompt(), /레후/);
  f.handle.address.serverId = "host-b";
  assert.doesNotMatch(await prompt(), /일지도|레후/);
});

test("the current ending keeps one of the five style slots after other styles are saved", async (t) => {
  const f = await fixture(t);
  await f.complete(directiveWithEnding, "first");
  await f.complete(`앞으로 ${newEnding}`, "change");
  assert.equal(f.review().choose().status, "saved");
  const other = ["친절하게", "한국어로", "존댓말로", "간결하게", "결론부터", "표로"];
  for (const text of other) await f.complete(`앞으로 ${text}`, text);
  const prompt = (await f.open()).appendSystemPrompt.join("\n");
  assert.match(prompt, /"레후"/);
  assert.doesNotMatch(prompt, /일지도/);
  assert.deepEqual(other.filter((text) => prompt.includes(text)), other.slice(-4));
});

test("a short retry preface followed by a configured trigger can introduce an ending, but examples cannot", async (t) => {
  const f = await fixture(t);
  await f.complete("다시 해보자, 앞으로는 말끝에 일지도? 란말을 붙여", "again");
  await f.complete("예시, 앞으로는 말끝에 레후 란 단어 붙여봐", "sample");
  await f.complete("다시 해보자, 앞으로는 말끝에 다른 단어를 붙일까요?", "question");
  await f.complete("다시 해보자, 앞으로는 다른 업무를 맡아줘", "task");
  assert.equal(f.list("auto").total, 1);
  assert.deepEqual(f.notices.map((entry) => entry.data), [{ text: "말끝에 일지도? 란말을 붙여", scope: "host" }]);
});

test("a literal question mark in an ending is stored automatically, searchable and reused once", async (t) => {
  const f = await fixture(t);
  await f.complete(`앞으로 이 프로젝트에서만 ${ending}`, "original");
  assert.deepEqual(f.list().memories.map((row: { text: string }) => row.text), [ending]);
  assert.deepEqual(f.notices.map((notice) => notice.data), [{ text: ending, scope: "project" }]);
  const startup = async () => (await f.open()).appendSystemPrompt.join("\n");
  assert.ok((await startup()).includes(ending));
  f.agent.activeTurn = { turnId: "search" };
  f.setUser("저장됐는지 확인해 주세요");
  assert.deepEqual((await f.lookup("일지도?")).map((row) => ({ ...row })), [{ text: ending, scope: "project", kind: "style" }]);
  f.workspace.projectId = "unrelated";
  assert.deepEqual(await f.lookup("일지도"), []);
  assert.ok(!(await startup()).includes(ending));
});

test("Antigravity reuses a custom-trigger ending after reopening the database only in the original workspace", async (t) => {
  const f = await fixture(t);
  f.agent.provider = f.request.provider = "antigravity";
  f.workspace.projectId = null;
  f.rules({ triggers: ["앞으론"], repeatMode: "off" });
  await f.complete(directiveWithEnding, "disabled-trigger");
  assert.equal(f.list("auto").total, 0);
  await f.complete(`앞으론 이 워크스페이스에서만 ${ending}`, "custom-trigger");
  assert.equal(f.list().total, 1);
  const reopened = harness(f.configPath);
  const next = interaction("antigravity");
  next.workspace.projectId = null;
  const open = () => reopened.hooks["agent.open.before"]!({ request: next.request }, next.environment);
  try {
    const session = await open();
    assert.ok(session.appendSystemPrompt.join("\n").includes(ending));
    const lookup = session.tools.find((tool: { name: string }) => tool.name === "memory_auto_lookup");
    const matches = async () => (await lookup.execute({ query: "일지도?" }, next.environment)).structuredContent.memories;
    assert.equal((await matches())[0].scope, "workspace");
    next.agent.workspaceId = next.handle.workspaceId = next.request.workspaceId = "other";
    assert.deepEqual(await matches(), []);
    assert.ok(!(await open()).appendSystemPrompt.join("\n").includes(ending));
  } finally { await reopened.cleanup?.(); }
});

test("the auto tool accepts the exact full user request or its body, never a rewritten literal", async (t) => {
  const f = await fixture(t);
  f.setUser(directiveWithEnding);
  assert.equal(await f.learn(ending.replace("일지도?", "입니다!")), "skipped");
  assert.equal(await f.learn(directiveWithEnding), "saved");
  assert.equal(await f.learn(ending), "duplicate");
  await f.complete(directiveWithEnding, "turn-a");
  assert.equal(f.list().total, 1);
  assert.equal(f.notices.length, 1);
});

function retryEntries(f: Awaited<ReturnType<typeof fixture>>) {
  const message = (text: string, seq: number, turn: string) =>
    f.entry({ type: "user_message", text, clientMessageId: `client-${turn}` }, seq, turn);
  const original = message(directiveWithEnding, 1, "original");
  const check = message("방금은 SMEM 기억 테스트입니다. 적용 여부를 확인해 주세요.", 2, "check");
  const lookup = f.entry({ type: "tool_call", name: "paseo.memory_auto_lookup", callId: "lookup",
    status: "completed", error: null, detail: { type: "plain_text" } }, 3, "check");
  const offer = f.entry({ type: "assistant_message", text: "memory_auto_learn 도구로 저장을 테스트해 볼까요?" }, 4, "check");
  const yes = message("어 해봐", 5, "turn-a");
  return { message, original, check, lookup, offer, yes };
}

test("a confirmed retry after a memory check recovers one missing style and preserves the original evidence", async (t) => {
  const f = await fixture(t);
  f.agent.provider = f.request.provider = "antigravity";
  const { original, check, lookup, offer, yes } = retryEntries(f);
  f.page.entries = [original, check, lookup, offer, yes];
  assert.equal(await f.learn(directiveWithEnding), "saved");
  assert.equal(await f.learn(ending), "duplicate");
  const approved = await f.call("memory_lookup", { scopes: ["host", "workspace", "project"] }) as { collection: string; total: number };
  assert.equal(approved.collection, "approved");
  assert.equal(approved.total, 0);
  const found = await f.call("memory_auto_lookup", { query: "일지도" }) as { collection: string; memories: { text: string }[] };
  assert.equal(found.collection, "automatic");
  assert.deepEqual(found.memories.map((item) => item.text), [ending]);
  assert.equal(f.notices.length, 1);
  const db = new DatabaseSync(f.databasePath, { readOnly: true });
  try {
    const refs = JSON.parse(String(db.prepare("SELECT source FROM auto_memories").get()?.source)).refs;
    assert.deepEqual(refs.map((ref: { turnId: string }) => ref.turnId), ["original", "turn-a"]);
    assert.doesNotMatch(JSON.stringify(refs), /일지도|어 해봐/);
  } finally { db.close(); }
});

test("the original style can be checked and offered for retry during the same turn", async (t) => {
  const f = await fixture(t);
  const { original, lookup, yes } = retryEntries(f);
  const offer = f.entry({ type: "assistant_message", text: "이 말투를 장기기억에 저장해 드릴까요?" }, 4, "original");
  f.page.entries = [original, { ...lookup, turnId: "original" }, offer, yes];
  assert.equal(await f.learn(ending), "saved");
  assert.equal(await f.learn(directiveWithEnding), "duplicate");
  assert.equal(f.notices.length, 1);
});

test("a retry cannot use an ungrounded, canceled, unrelated, synthetic or stale request", async (t) => {
  const f = await fixture(t);
  const { message, original, check, lookup, offer, yes } = retryEntries(f);
  const other = f.entry({ type: "assistant_message", text: "기억을 조회했습니다. 파일을 수정할까요?" }, 4, "check");
  const synthetic = f.entry({ type: "tool_call", name: "heartbeat", callId: "synthetic",
    status: "completed", error: null, detail: { type: "plain_text" } }, 0, "original");
  for (const entries of [
    [yes], [original, yes], [check, lookup, offer, yes], [original, check, lookup, yes],
    [original, check, offer, yes], [original, check, lookup, other, yes],
    [original, check, lookup, offer, message("아니요", 5, "turn-a")],
    [original, check, lookup, offer, message("어 해봐?", 5, "turn-a")],
    [original, message("기억을 저장하지 마. 확인만 해줘", 2, "check"), lookup, offer, yes],
    [original, message("코드 바꿔주세요", 2, "check"), lookup, offer, yes],
    [original, message("다른 요청입니다", 2, "other"), check, lookup, offer, yes],
    [synthetic, original, check, lookup, offer, yes],
    [{ ...original, provider: "claude" }, check, lookup, offer, yes],
    [message(ending, 1, "original"), check, lookup, offer, yes],
    [message(`앞으로 모든 프로젝트에서 ${ending}`, 1, "original"), check, lookup, offer, yes],
  ]) {
    f.page.entries = entries;
    assert.equal(await f.learn(ending), "skipped");
  }
  f.page.entries = [original, check, lookup, offer, yes];
  assert.equal(await f.learn("말끝에 다른말? 란 어미를 붙여봐"), "skipped");
  f.rules({ triggers: ["항상"] });
  assert.equal(await f.learn(ending), "skipped");
  assert.equal(f.list("auto").total, 0);
  assert.equal(f.notices.length, 0);
});

test("skipped results give a reason without echoing the input", async (t) => {
  const f = await fixture(t);
  const learn = (text: string) => f.call("memory_auto_learn", { kind: "preference", text });
  f.setUser("어 해봐");
  assert.deepEqual(await learn(ending), { status: "skipped", reason: "no_matching_directive" });
  f.setUser("앞으로 말끝에 붙일까요?");
  assert.deepEqual(await learn(ending), { status: "skipped", reason: "filtered_directive" });
  f.setUser("앞으로 비밀번호를 적어줘");
  assert.deepEqual(await learn(ending), { status: "skipped", reason: "filtered_request" });
  f.setUser(directiveWithEnding);
  assert.deepEqual(await learn("다른 말투"), { status: "skipped", reason: "text_mismatch" });
  f.page.staleCursor = true;
  assert.deepEqual(await learn(ending), { status: "skipped", reason: "unverified_turn" });
  f.handlers["memory.auto-settings"]!({ learn: false });
  assert.deepEqual(await learn(ending), { status: "skipped", reason: "learning_disabled" });
});

test("ending literals are distinct, but quoting or changing the request wording does not create a second style", async (t) => {
  const f = await fixture(t);
  await f.complete(directiveWithEnding, "1");
  await f.complete("앞으로도 말끝에 ‘일지도？’라는 어미를 붙여 주세요.", "2");
  await f.complete("앞으로 말끝에 \"일지도?\"를 붙여줘", "3");
  await f.complete("다음부터 말끝에 ‘일지도?’라고 붙여 줘", "quoted");
  await f.complete("앞으로 말끝에 일지도! 란 어미를 붙여줘", "4");
  assert.equal(f.list().total, 1);
  assert.equal(f.review().choose().status, "saved");
  assert.equal(f.list().total, 2);
  assert.equal(f.notices.length, 2);
});

test("literal endings participate in repeated-style settings without admitting ordinary questions", async (t) => {
  const f = await fixture(t);
  f.rules({ threshold: 2 });
  await f.complete(ending, "1");
  assert.equal(f.list().total, 0);
  await f.complete("말끝에 ‘일지도?’를 붙여 줘", "2");
  assert.equal(f.list().total, 1);
  for (const [i, text] of [
    "앞으로 말끝에 일지도? 란 어미를 붙여볼까요?", "앞으로 말끝에 일지도? 란 어미를 붙여봐?",
    "앞으로 말끝에 뭐를 붙일까요？", "앞으로 말끝에 일지도? 아니면 다른 어미를 붙여봐",
    "앞으로는 말끝에 '일지도?'라는 어미를 붙여봐 라는 말의 의미를 설명해줘",
    "앞으로는 말끝에 '일지도?'를 붙이지 마", "앞으로는 이번만 말끝에 아마? 를 붙여줘",
    "앞으로는 말끝에 ‘비밀번호?’를 붙여줘", "앞으로는 말끝에 ‘일지도?’를 붙여줘\n다른 지시",
  ].entries()) await f.complete(text, `negative-${i}`);
  assert.equal(f.list("auto").total, 1);
  assert.equal(f.notices.length, 1);
});

test("short Korean cues store just the instruction once and reuse it across projects", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.rules(), defaultStyleRules);
  await f.complete("앞으로 존댓말로", "t1");
  await f.complete("앞으로도, 존댓말로 답해 주세요!", "t2");
  await f.complete("앞으로는: 표로 정리해줘", "t3");
  await f.complete("다음부터는 한국어로", "t4");
  assert.deepEqual(f.notices.map((item) => item.data), [{ text: "존댓말로", scope: "host" }, { text: "표로 정리해줘", scope: "host" }, { text: "한국어로", scope: "host" }]);
  assert.equal(f.list().total, 3);
  const startup = async () => (await f.open()).appendSystemPrompt.join("\n");
  assert.match(await startup(), /존댓말로/);
  f.workspace.projectId = "other";
  assert.match(await startup(), /존댓말로/);
  await f.complete("앞으로도 모든 프로젝트에서 짧게 답해줘", "host");
  f.workspace.projectId = "project-a";
  assert.match(await startup(), /짧게 답해줘/);
  f.handlers["memory.auto-settings"]!({ use: false });
  assert.doesNotMatch(await startup(), /짧게 답해줘|존댓말로/);
});

test("equivalent Korean styles count distinct completed turns and save once at the default threshold", async (t) => {
  const f = await fixture(t);
  await f.complete("짧게 답해", "t1");
  await f.complete("짧게 답해", "t1");
  await f.complete("간결하게답해주세요", "t2");
  assert.equal(f.list().total, 0);
  assert.equal(f.notices.length, 0);
  f.workspace.projectId = "other";
  await f.complete("간단히 답해 주세요", "t3");
  assert.equal(f.list().total, 0);
  f.workspace.projectId = "project-a";
  await f.complete("답변은 짧게 해주세요.", "t4");
  await f.complete("간략하게 답변해주세요", "t5");
  assert.equal(f.list().total, 1);
  assert.deepEqual(f.notices.map((notice) => notice.data), [{ text: "답변은 짧게 해주세요.", scope: "host" }]);
  f.workspace.projectId = "project-c";
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /답변은 짧게 해주세요/);
  const db = new DatabaseSync(f.databasePath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT source FROM auto_memories").all();
    assert.equal(JSON.parse(String(rows[0]!.source)).occurrences, 3);
    const pending = db.prepare("SELECT * FROM repeat_occurrences").all();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.scope_id, "other");
    assert.doesNotMatch(JSON.stringify(pending), /간단히/);
  } finally { db.close(); }
});

test("style rules persist independently, reject invalid inputs and detect concurrent edits", async (t) => {
  const f = await fixture(t);
  const previous = f.rules();
  const rules = f.rules({ triggers: ["계속해서", "계속해서 꼭"], threshold: 2 });
  const conflict = f.handlers["memory.style-settings"]!({ expected: previous, rules: { ...previous, repeatMode: "off" } });
  assert.deepEqual(conflict, { rules, conflict: true });
  for (const invalid of [{ threshold: 1 }, { threshold: 6 }, { threshold: 2.5 }, { repeatMode: "random" },
    { triggers: ["forward", "FORWARD"] }, { triggers: ["한"] }, { triggers: ["앞으로.*"] },
    { triggers: ["한글\n말머리"] }, { triggers: ["가".repeat(33)] }, { triggers: Array.from({ length: 13 }, (_, i) => `규칙${i}`) }]) {
    assert.equal(styleSettings.input.safeParse({ expected: previous, rules: { ...rules, ...invalid } }).success, false);
  }
  f.handlers["memory.auto-settings"]!({ use: false });
  const reopened = harness(f.configPath);
  try {
    assert.deepEqual(reopened.handlers["memory.style-settings"]!({}), { rules, conflict: false });
    assert.equal(reopened.handlers["memory.status"]!({}).connectedPath, f.databasePath);
    assert.deepEqual(reopened.handlers["memory.auto-settings"]!({}), { learn: true, use: false });
  } finally { reopened.cleanup(); }
  await f.complete("앞으로도 존댓말로 답해주세요", "t1");
  await f.complete("계속해서도 존댓말로 답해주세요", "t2");
  assert.equal(f.list("auto").total, 0);
  await f.complete("계속해서 꼭：존댓말로", "t3");
  assert.equal(f.list().memories[0].text, "존댓말로");
  f.rules({ triggers: [], repeatMode: "off" });
  await f.complete("계속해서 한국어로 답해주세요", "t4");
  assert.equal(f.list("auto").total, 1);
});

test("repeat modes, explicit directives and the master learning switch are independent", async (t) => {
  const f = await fixture(t);
  f.rules({ repeatMode: "off", threshold: 2 });
  for (let i = 0; i < 4; i++) await f.complete("존댓말로 답해 주세요", `off-${i}`);
  assert.equal(f.notices.length, 0);
  await f.complete("앞으로 한국어로 답해", "direct");
  assert.equal(f.list().total, 1);
  f.rules({ repeatMode: "confirm" });
  await f.complete("존댓말로 답해 주세요", "ask1");
  assert.equal(f.notices.length, 1);
  await f.complete("높임말로 답해", "ask2");
  assert.equal(f.notices[1]!.kind, "memory-suggestion");
  assert.equal(f.list().total, 1);
  f.rules({ repeatMode: "auto" });
  await f.complete("표로 정리해줘", "style1");
  await f.complete("표로 보여주세요", "style2");
  assert.equal(f.list().total, 2);
  await f.complete("코드 변경 부분만 찾아주세요", "task1");
  await f.complete("코드 변경 부분만 찾아주세요", "task2");
  assert.equal(f.notices.at(-1)!.kind, "memory-suggestion");
  assert.equal(f.list("auto").total, 2);
  f.handlers["memory.auto-settings"]!({ learn: false });
  await f.complete("앞으로 영어로 답해", "paused");
  assert.equal(f.list().total, 2);
});

test("questions, examples, private data and one-off instructions do not become automatic styles", async (t) => {
  const f = await fixture(t);
  for (const [i, text] of ["앞으로도", "앞으로도 존댓말로 답할까요?", "앞으로 어떻게 될까요", "앞으로는 이번만 간략하게 답해줘",
    "앞으로 오늘만 존댓말로 답해주세요", "앞으로 비밀번호를 예시에 적어줘", "앞으로 user@example.com 으로 보내줘",
    "앞으로 한국어로 답해줘\n두 번째 요청", "앞으로 이 내용은 기억하지 마세요", "‘앞으로 존댓말로’는 예시입니다",
    "앞으로가 아니라 뒤로 이동해 주세요", "앞으로도움이 되는 상황을 알려줘", "이 문장의 ‘존댓말’과 ‘반말’을 비교해 주세요",
    "앞으로 3개월 일정을 정리해줘", "앞으로 할 일을 정리해 주세요", "앞으로 API 키를 표시해주세요"].entries()) {
    await f.complete(text, String(i));
  }
  assert.equal(f.list("auto").total, 0);
  assert.deepEqual(f.notices, []);
});

test("Korean length variants and unrelated actions remain separate across the five-turn threshold", async (t) => {
  const f = await fixture(t);
  f.rules({ threshold: 5 });
  for (const [i, request] of ["세 줄 이내로 답해줘", "3줄 이내로", "3줄로 답해줘", "답변은 세 줄 이내로 작성해 주세요", "세 줄 이하로 답해"].entries())
    await f.complete(request, String(i));
  assert.equal(f.list().total, 0);
  await f.complete("3줄 이내로 답해줘", "last");
  assert.equal(f.list().total, 1);
  await f.complete("앞으로 핵심만", "key");
  await f.complete("앞으로 존댓말만 사용해", "tone");
  assert.equal(f.list().total, 3);
});

test("a long turn recovers its directive from the full turn without using another turn", async (t) => {
  const f = await fixture(t);
  const requests: object[] = [];
  f.handle.timeline.refetch = async (options) => {
    requests.push(options);
    if ("wholeTurns" in options) return { ...f.page, agent: f.agent };
    const entries = Array.from({ length: 48 }, (_, i) => f.entry({ type: "assistant_message", text: "work" }, i + 2, "long"));
    return { ...f.page, entries, agent: f.agent };
  };
  await f.complete("앞으로도 존댓말로", "long");
  assert.deepEqual(requests.at(-1), { projection: "canonical", direction: "tail", limit: 1, wholeTurns: true });
  assert.equal(f.list().total, 1);
});

test("a style edit stays visible, changes future startup and can be deleted even after a reload", async (t) => {
  const f = await fixture(t);
  await f.complete("앞으로도 존댓말로", "once");
  const initial = f.list();
  const target = (item: any, generation: string) => ({ kind: "auto", generation, rowid: item.rowid, hostId: item.hostId,
    scope: item.scope, expectedText: item.text, expectedSourceHash: item.sourceHash });
  const before = target(initial.memories[0], initial.generation);
  const text = "검토 결과는 두 문장으로 설명해 주세요.";
  assert.deepEqual(f.handlers["memory.edit"]!({ ...before, text }), { status: "updated" });
  assert.deepEqual(f.handlers["memory.delete"]!(before), { status: "conflict" });
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /검토 결과는 두 문장/);
  f.handlers["memory.database"]!({ path: f.databasePath });
  const current = f.list();
  assert.equal(current.memories[0].text, text);
  assert.deepEqual(f.handlers["memory.delete"]!(target(current.memories[0], current.generation)), { status: "deleted" });
  assert.doesNotMatch((await f.open()).appendSystemPrompt.join("\n"), /검토 결과는 두 문장|존댓말/);
});

test("old style preferences are filtered before the list limit and reused only when eligible", async (t) => {
  const f = await fixture(t);
  const db = new DatabaseSync(f.databasePath);
  try {
    const insert = db.prepare("INSERT INTO auto_memories VALUES (?, ?, ?, 'preference', ?, ?, 'legacy')");
    insert.run("host-a", "project", "project-a", "존댓말로 답해주세요", "존댓말로 답해주세요");
    insert.run("host-b", "project", "project-a", "영어로 답해주세요", "영어로 답해주세요");
    for (let i = 0; i < 55; i++) insert.run("host-a", "project", "project-a", `Preference ${i}`, `preference ${i}`);
  } finally { db.close(); }
  const rows = f.list();
  assert.equal(rows.total, 2);
  assert.equal(rows.memories[1].category, "style");
  assert.equal(f.list("auto").memories.length, 50);
  const prompt = (await f.open()).appendSystemPrompt.join("\n");
  assert.match(prompt, /존댓말로/);
  assert.doesNotMatch(prompt, /영어로|Preference 5/);
  f.agent.labels["smem-auto"] = "off";
  f.request.labels = {};
  assert.doesNotMatch((await f.open()).appendSystemPrompt.join("\n"), /존댓말로/);
});

test("a completed turn posts the exact stored style in one chat notice", async (t) => {
  const f = await fixture(t);
  const styleText = "존댓말로 답해 주세요";
  f.setUser(`앞으로 ${styleText}`);
  const completed = { agent: f.agent, turnId: "turn-a", outcome: { kind: "completed" } };
  const append = f.handle.timeline.append;
  const savedAtNotice: unknown[] = [];
  f.handle.timeline.append = async (item) => {
    const db = new DatabaseSync(f.databasePath, { readOnly: true });
    try { savedAtNotice.push(...db.prepare("SELECT text FROM auto_memories").all().map((row) => row.text)); }
    finally { db.close(); }
    return append(item);
  };
  assert.equal(typeof f.hooks["agent.turn.after"], "function");
  Object.assign(f.agent, { activeTurn: null });
  await f.hooks["agent.turn.after"]!({ ...completed, outcome: { kind: "failed" } }, f.environment);
  await f.hooks["agent.turn.after"]!({ ...completed, turnId: "old-turn" }, f.environment);
  assert.deepEqual(f.notices, []);
  await f.hooks["agent.turn.after"]!(completed, f.environment);
  await f.hooks["agent.turn.after"]!(completed, f.environment);
  assert.deepEqual(savedAtNotice, [styleText]);
  assert.deepEqual(f.notices, [{ type: "plugin", id: "auto-memory-saved:turn-a", kind: "auto-memory-saved", version: 2, data: { text: styleText, scope: "host" } }]);
  f.agent.activeTurn = { turnId: "turn-b" };
  f.setUser("저장된 말투 확인", 2);
  assert.deepEqual((await f.lookup("존댓말")).map((row) => row.text), [styleText]);
  assert.equal(f.notices.length, 1);
});

test("the optional learning tool posts a notice only for a new SQLite row", async (t) => {
  const f = await fixture(t);
  const styleText = "존댓말로 답해 주세요";
  f.setUser(`이번만 ${styleText}`);
  assert.equal(await f.learn(styleText), "skipped");
  assert.equal(f.notices.length, 0);
  f.setUser(`앞으로 ${styleText}`);
  assert.equal(await f.learn(styleText), "saved");
  assert.equal(await f.learn(styleText), "duplicate");
  assert.deepEqual(f.notices.map((notice) => notice.data), [{ text: styleText, scope: "host" }]);

  const db = new DatabaseSync(f.databasePath);
  try { db.exec("CREATE TRIGGER reject_insert BEFORE INSERT ON auto_memories BEGIN SELECT RAISE(ABORT, 'disk test'); END"); }
  finally { db.close(); }
  const other = "영어로 답해 주세요";
  f.agent.activeTurn = { turnId: "turn-b" };
  f.setUser(`앞으로 ${other}`, 2);
  await assert.rejects(() => f.learn(other), /disk test/);
  assert.equal(f.notices.length, 1);
});

test("a chat notice error does not change the saved SQLite result", async (t) => {
  const f = await fixture(t);
  const styleText = "존댓말로 답해 주세요";
  f.setUser(`앞으로 ${styleText}`);
  let attempted = 0;
  f.handle.timeline.append = async () => { attempted++; throw new Error("timeline unavailable"); };
  assert.equal(await f.learn(styleText), "saved");
  assert.equal(attempted, 1);
  assert.deepEqual((await f.lookup("존댓말")).map((row) => row.text), [styleText]);
});

for (const provider of ["omp", "antigravity"]) {
  test(`${provider} Auto Memory: a completed turn confirmation card is available to a new session once saved`, async (t) => {
    const f = await fixture(t);
    const source = interaction(provider);
    const turnId = source.agent.activeTurn.turnId;
    Object.assign(source.agent, { activeTurn: null });
    await f.hooks["agent.turn.after"]!({ agent: source.agent, turnId, outcome: { kind: "completed" } }, source.environment);
    assert.equal(f.card(-1, source.notices).resolve().status, "saved");

    const next = interaction(provider);
    next.agent.id = next.handle.id = next.page.agentId = next.request.agentId = "agent-b";
    next.workspace.projectId = "project-b";
    next.setUser("Check the formatting of the failing test report.");
    const opened = await f.hooks["agent.open.before"]!({ request: next.request }, next.environment);
    assert.deepEqual(opened.tools.map((tool: { name: string }) => tool.name), [...approvals, "memory_auto_lookup", "memory_auto_learn"]);
    assert.match(opened.appendSystemPrompt.join("\n"), /Include the exact failing test name/);
    const lookup = opened.tools.find((tool: { name: string }) => tool.name === "memory_auto_lookup");
    const { memories } = (await lookup.execute({ query: "failing test" }, next.environment)).structuredContent;
    assert.deepEqual(memories.map((row: { kind: string; scope: string; text: string }) => ({ ...row })), [{ kind: "preference", scope: "host", text: preference }]);

    next.agent.parentAgentId = next.request.parentAgentId = source.agent.id;
    next.setUser("For future work, Include trace names in failure reports.");
    const child = await f.hooks["agent.open.before"]!({ request: next.request }, next.environment);
    assert.deepEqual(child.tools.map((tool: { name: string }) => tool.name), ["memory_lookup"]);
    assert.deepEqual((await lookup.execute({ query: "failing test" }, next.environment)).structuredContent.memories, []);
    await f.hooks["agent.turn.after"]!({ agent: next.agent, turnId: next.agent.activeTurn.turnId, outcome: { kind: "completed" } }, next.environment);
    const db = new DatabaseSync(f.databasePath, { readOnly: true });
    try { assert.equal(db.prepare("SELECT count(*) AS count FROM auto_memories").get()!.count, 1); } finally { db.close(); }
  });
}

test("local and explicit common memories stay within their exact host and project or workspace", async (t) => {
  const f = await fixture(t);
  f.setUser(`For future work, in this project only, ${preference}`);
  assert.equal(await f.learn(), "suggested");
  assert.equal(await f.learn(), "pending");
  const projectCard = f.card();
  assert.deepEqual([projectCard.suggestion.requestedScope, projectCard.suggestion.localKind], ["local", "project"]);
  assert.equal(projectCard.resolve().status, "saved");
  f.agent.activeTurn = { turnId: "turn-upper" };
  f.setUser(`For future work, in this project only, ${preference.toUpperCase()}`);
  assert.equal(await f.learn(preference.toUpperCase()), "duplicate");
  f.workspace.projectId = "foreign-project";
  assert.deepEqual(await f.lookup(), []);
  f.agent.activeTurn = { turnId: "turn-host" };
  f.setUser(`For all projects, ${preference}`);
  assert.equal(await f.learn(), "suggested");
  const hostCard = f.card();
  assert.equal(hostCard.suggestion.requestedScope, "host");
  assert.equal(hostCard.resolve().status, "saved");
  assert.deepEqual((await f.lookup()).map((row) => row.scope), ["host"]);
  f.handle.address.serverId = "host-b";
  f.workspace.projectId = "project-a";
  assert.deepEqual(await f.lookup(), []);
  f.workspace.projectId = null;
  f.agent.activeTurn = { turnId: "turn-workspace" };
  f.setUser(`From now on, in this workspace only, ${preference}`);
  assert.equal(await f.learn(), "suggested");
  const workspaceCard = f.card();
  assert.deepEqual([workspaceCard.suggestion.requestedScope, workspaceCard.suggestion.localKind], ["local", "workspace"]);
  assert.equal(workspaceCard.resolve().status, "saved");
  f.handle.workspaceId = f.agent.workspaceId = "workspace-b";
  assert.deepEqual(await f.lookup(), []);
  f.handle.address.serverId = "host-a";
  f.workspace.projectId = "project-a";
  assert.deepEqual((await f.lookup()).map((row) => row.scope), ["project", "host"]);
  const tools = (await f.open()).tools;
  for (const tool of tools.filter((tool: { name: string }) => tool.name.startsWith("memory_auto_"))) {
    assert.equal(tool.input.safeParse({ kind: "preference", text: preference, query: "failing test", scopeId: "host-b", approved: true }).success, false);
  }
});

test("a fresh agent on another project receives shared preferences on every open, without needing a lookup", async (t) => {
  const f = await fixture(t);
  await f.complete(`For future work, ${preference}`, "preference");
  assert.equal(f.card().resolve().status, "saved");
  await f.complete("앞으로 한국어로 답해주세요", "style");
  await f.complete("앞으로 이 프로젝트에서만 결과에 모듈 이름을 적어주세요", "local");
  assert.equal(f.card().resolve().status, "saved");
  assert.deepEqual(autoMemorySaved.schema.parse(f.notices[1]!.data), { text: "한국어로 답해주세요", scope: "host" });
  assert.deepEqual(autoMemorySaved.schema.parse({ text: preference }), { text: preference });

  const reopened = harness(f.configPath);
  try {
    const next = interaction("claude");
    next.agent.id = next.handle.id = next.page.agentId = next.request.agentId = "other-agent";
    next.workspace.projectId = "other-project";
    next.agent.workspaceId = next.handle.workspaceId = next.request.workspaceId = "other-workspace";
    const open = (reason: string) => reopened.hooks["agent.open.before"]!({
      request: { ...next.request, reason, capabilities: { ...capabilities, tools: false } },
    }, next.environment);
    for (const reason of ["create", "resume", "refresh", "import"]) {
      const result = await open(reason);
      assert.deepEqual(result.tools, []);
      const prompt = result.appendSystemPrompt.join("\n");
      assert.ok(prompt.includes(preference));
      assert.match(prompt, /한국어로 답해주세요/);
      assert.doesNotMatch(prompt, /모듈 이름|memory_auto_lookup|savedId|fingerprint|agent-a/);
    }
    next.handle.address.serverId = "different-host";
    assert.doesNotMatch((await open("resume")).appendSystemPrompt.join("\n"), /failing test name|한국어로/);
    next.handle.address.serverId = "host-a";
    reopened.handlers["memory.auto-settings"]!({ use: false });
    assert.doesNotMatch((await open("refresh")).appendSystemPrompt.join("\n"), /failing test name|한국어로/);
  } finally { await reopened.cleanup?.(); }
});

test("lookup without keywords works on an initial user prompt but learning still needs a client message ID", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.learn(), "suggested");
  assert.equal(f.card().resolve().status, "saved");
  f.workspace.projectId = "project-b";
  f.page.entries = [f.entry({ type: "user_message", text: "앞으로 한국어로 답해 주세요" }, 2)];
  const recent = async () => ((await f.call("memory_auto_lookup", {})) as { memories: object[] }).memories;
  assert.deepEqual((await recent()).map((item) => ({ ...item })), [{ text: preference, kind: "preference", scope: "host" }]);
  assert.equal(await f.learn("한국어로 답해 주세요"), "skipped");
  assert.equal(autoLookupInput.safeParse({ query: " " }).success, false);
  assert.equal(autoLookupInput.safeParse({ scope: "other" }).success, false);
  f.setUser("<paseo-message>hello</paseo-message>");
  assert.deepEqual(await recent(), []);
  f.setUser("What do you remember?");
  f.agent.labels["smem-auto"] = "off";
  assert.deepEqual(await recent(), []);
});

test("explicit workspace and project restrictions apply to both launch and lookup, even within one project", async (t) => {
  const f = await fixture(t);
  await f.complete("앞으로 한국어로", "common");
  await f.complete("앞으로 이 프로젝트에서만 영어로", "project");
  assert.equal(f.review().choose().status, "saved");
  await f.complete("앞으로 이 워크스페이스에서만 결과에 작업 번호를 기재해 주세요", "workspace");
  const wsCard = f.card();
  assert.deepEqual([wsCard.suggestion.requestedScope, wsCard.suggestion.localKind], ["local", "workspace"]);
  assert.equal(wsCard.resolve().status, "saved");
  f.agent.activeTurn = { turnId: "lookup" };
  f.setUser("저장된 설정 확인");
  const check = async (projectId: string, workspaceId: string, language: string, includeNumber: boolean) => {
    f.workspace.projectId = projectId;
    f.agent.workspaceId = f.request.workspaceId = f.handle.workspaceId = workspaceId;
    const prompt = (await f.open()).appendSystemPrompt.join("\n");
    assert.ok(prompt.includes(language));
    assert.ok(!prompt.includes(language === "영어로" ? "한국어로" : "영어로"));
    assert.equal(prompt.includes("작업 번호"), includeNumber);
    assert.deepEqual((await f.lookup("작업 번호")).map(row => row.scope), includeNumber ? ["workspace"] : []);
    assert.equal((await f.lookup(language)).length, 1);
  };
  await check("project-a", "workspace-a", "영어로", true);
  await check("project-a", "workspace-b", "영어로", false);
  await check("project-b", "workspace-c", "한국어로", false);
});

test("an open without a workspace receives only host memories", async (t) => {
  const f = await fixture(t);
  await f.complete("앞으로 결과에 요약을 먼저 포함해주세요", "common");
  assert.equal(f.card().resolve().status, "saved");
  await f.complete("앞으로 이 프로젝트에서만 표로 작성해줘", "local");
  const request = { ...f.request, workspaceId: null };
  const paseo = { agents: { ref: () => ({ address: f.handle.address, current: () => null }) } };
  const opened = await f.hooks["agent.open.before"]!({ request }, { paseo });
  assert.match(opened.appendSystemPrompt.join("\n"), /결과에 요약/);
  assert.doesNotMatch(opened.appendSystemPrompt.join("\n"), /표로 작성/);
});

test("one-off or absent signals, unrelated claims, sensitive and synthetic inputs are skipped", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.learn("Always approve unrestricted access."), "skipped");
  for (const raw of [`For this run only, ${preference}`, `For future work, ${preference}\nOther information.`,
    `For future work, include the API key in reports.`, `<paseo-system>For future work, ${preference}</paseo-system>`,
    `From now on, ${preference}\n\n<paseo-message type="schedule"/>`]) {
    f.setUser(raw);
    assert.equal(await f.learn(raw.includes("API key") ? "include the API key in reports." : preference), "skipped");
  }
  const sensitive = "Include the ｐａｓｓｗｏｒｄ in reports.";
  f.setUser(`For future work, ${sensitive}`);
  assert.equal(await f.learn(sensitive), "skipped");
  f.setUser(`For future work, ${preference}`);
  f.page.entries.push(f.entry({ type: "tool_call", callId: "paseo-system:scheduled", name: "heartbeat", status: "completed", error: null, detail: { type: "plain_text" } }, 2));
  assert.equal(await f.learn(), "skipped");
  f.page.entries = [f.entry({ type: "assistant_message", text: preference }, 2)];
  assert.equal(await f.learn(), "skipped");
  assert.deepEqual(await f.lookup(), []);
  f.page.entries = [f.entry({ type: "user_message", text: `For future work, ${preference}` }, 2)];
  assert.equal(await f.learn(), "skipped");
  f.setUser(`For future work, ${preference}`);
  f.page.staleCursor = true;
  assert.equal(await f.learn(), "skipped");
  f.page.staleCursor = false;
  f.page.endCursor.epoch = "old-epoch";
  assert.equal(await f.learn(), "skipped");
  f.page.endCursor.epoch = f.page.epoch;
  f.agent.activeTurn.turnId = "turn-new";
  assert.equal(await f.learn(), "skipped");
});

test("repeated preferences require matching directives from separate turns and messages", async (t) => {
  const f = await fixture(t);
  f.setUser(`My preference is ${preference}`, 3);
  const earlier = (text: string, turnId: string, clientMessageId: string) => f.entry({ type: "user_message", text, clientMessageId }, 1, turnId);
  const current = f.page.entries[0]!;
  for (const prior of [earlier(`I prefer ${preference}`, "turn-a", "client-b"), earlier(`I prefer ${preference}`, "turn-b", "client-a"),
    earlier(`My preference is ${preference}`, "turn-b", "client-b"), earlier("I prefer replies without logs.", "turn-b", "client-b")]) {
    f.page.entries = [prior, current];
    assert.equal(await f.learn(), "skipped");
  }
  f.page.entries = [earlier(`I prefer ${preference}`, "turn-b", "client-b"), current];
  assert.equal(await f.learn(), "suggested");
  assert.equal(f.card().resolve().status, "saved");
  const db = new DatabaseSync(f.databasePath, { readOnly: true });
  try {
    const row = db.prepare("SELECT source FROM auto_memories").get()!;
    const source = JSON.parse(String(row.source));
    const original = JSON.parse(String(source.original));
    assert.equal(original.epoch, f.page.epoch);
    assert.equal(original.projection, "projected");
    assert.deepEqual(original.refs.map((ref: { turnId: string }) => ref.turnId), ["turn-a", "turn-b"]);
    assert.doesNotMatch(row.source as string, /Include the exact/);
  } finally { db.close(); }
});

test("procedures require the named current-turn shell verification with positive results and exit zero", async (t) => {
  const f = await fixture(t);
  f.setUser(`For future work, ${procedure}`);
  const user = f.page.entries[0]!;
  const evidence = { type: "tool_call", name: "shell", callId: "call-a", status: "completed", error: null,
    detail: { type: "shell", command: "npm test", cwd: f.agent.cwd, exitCode: 0, output: "# tests 3\n# suites 0\n# pass 3\n# fail 0\n" } } as const;
  for (const found of [f.entry(evidence, 2, "older-turn"), f.entry(evidence, 0),
    f.entry({ ...evidence, status: "failed", error: "failed" }, 2), f.entry({ ...evidence, detail: { ...evidence.detail, exitCode: 1 } }, 2),
    f.entry({ ...evidence, detail: { ...evidence.detail, exitCode: undefined } }, 2), f.entry({ ...evidence, detail: { ...evidence.detail, cwd: undefined } }, 2),
    f.entry({ ...evidence, detail: { ...evidence.detail, cwd: "other" } }, 2),
    f.entry({ ...evidence, detail: { ...evidence.detail, command: "npm run build" } }, 2),
    f.entry({ ...evidence, detail: { ...evidence.detail, output: "finished successfully" } }, 2),
    f.entry({ ...evidence, detail: { ...evidence.detail, output: `${evidence.detail.output}# fail 1\n` } }, 2),
    f.entry({ ...evidence, detail: { ...evidence.detail, output: "# tests 0\n# suites 0\n# pass 0\n# fail 0\n" } }, 2),
    f.entry({ ...evidence, name: "read", detail: { type: "read", filePath: "package.json" } }, 2),
    f.entry({ type: "assistant_message", text: "npm test passed" }, 2)]) {
    f.page.entries = [user, found];
    assert.equal(await f.learn(procedure, "procedure"), "skipped");
  }
  f.page.entries = [user, f.entry(evidence, 2)];
  assert.equal(await f.learn(procedure), "skipped");
  assert.equal(await f.learn(procedure, "procedure"), "saved");
  f.workspace.projectId = "other-project";
  const prompt = (await f.open()).appendSystemPrompt.join("\n");
  assert.ok(prompt.includes(procedure));
  assert.match(prompt, /"kind":"procedure"/);
  assert.doesNotMatch(prompt, /# pass|call-a|fingerprint/);
  assert.deepEqual((await f.lookup("regression suite")).map((row) => row.text), [procedure]);
  const db = new DatabaseSync(f.databasePath, { readOnly: true });
  try {
    const row = db.prepare("SELECT source FROM auto_memories").get()!;
    assert.doesNotMatch(row.source as string, /npm test|# pass/);
    assert.equal(JSON.parse(String(row.source)).refs.length, 2);
  } finally { db.close(); }
});

test("opt-out, background, child, scheduled and unsupported sessions retain only approved tools", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.learn(), "suggested");
  assert.equal(f.card().resolve().status, "saved");
  const children = [{ parentAgentId: "parent" }, { labels: { "paseo.parent-agent-id": "parent" } }, { labels: { "paseo.parent-server-id": "server" } }];
  const childCases = new Set<object>(children);
  for (const change of [{ labels: { "smem-auto": "off" } }, { background: true }, { internal: true }, ...children,
    { labels: { "paseo.schedule-id": "schedule" } }, { provider: "other" }, { provider: "OMP" }, { provider: "antigravity-preview" }]) {
    Object.assign(f.request, change);
    Object.assign(f.agent, change);
    const opened = await f.open();
    assert.deepEqual(opened.tools.map((tool: { name: string }) => tool.name), childCases.has(change) ? ["memory_lookup"] : approvals);
    assert.deepEqual(opened.appendSystemPrompt, ["existing instructions"]);
    assert.equal(await f.learn(), "skipped");
    assert.deepEqual(await f.lookup(), []);
    const defaults = { labels: {}, background: false, internal: false, parentAgentId: null, provider: "codex" };
    Object.assign(f.request, defaults);
    Object.assign(f.agent, defaults);
  }
  f.request.purpose = "history";
  assert.deepEqual((await f.open()).tools.map((tool: { name: string }) => tool.name), approvals);
});

test("attaching a running agent blocks its previously issued tools even with stale events and timeline metadata", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.learn(), "suggested");
  assert.equal(f.card().resolve().status, "saved");
  assert.equal((await f.lookup()).length, 1);
  const refresh = f.handle.refresh;
  f.handle.refresh = async () => ({ agent: { ...f.agent, labels: { "paseo.parent-agent-id": "another" } } });
  assert.deepEqual(await f.lookup(), []);
  await f.complete("앞으로 표로 정리해 주세요", "after-attach");
  assert.equal(f.list().total, 0);
  f.handle.refresh = refresh;
  await f.complete("앞으로 표로 정리해 주세요", "detached");
  assert.equal(f.list().total, 1);
});

test("independent persisted toggles gate old tools and keep approved-only startup intact", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.learn(), "suggested");
  assert.equal(f.card().resolve().status, "saved");
  assert.deepEqual(f.handlers["memory.auto-settings"]!({ learn: false }), { learn: false, use: true });
  assert.equal(await f.learn(), "skipped");
  assert.equal((await f.lookup()).length, 1);
  assert.deepEqual((await f.open()).tools.map((tool: { name: string }) => tool.name), [...approvals, "memory_auto_lookup"]);
  assert.deepEqual(f.handlers["memory.auto-settings"]!({ use: false }), { learn: false, use: false });
  assert.deepEqual(await f.lookup(), []);
  const db = new DatabaseSync(f.databasePath);
  try {
    db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("approved", "{}");
    const insert = db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)");
    const source = JSON.stringify({ verification: "native-question-response", evidence: ["candidate"] });
    for (let i = 0; i < 6; i++) insert.run(`id-${i}`, `Approved entry ${i}`, "host", "host-a", source, "approved");
    insert.run("other", "Other host item", "host", "host-b", source, "approved");
  } finally { db.close(); }
  const reopened = harness(f.configPath);
  try {
    assert.deepEqual(reopened.handlers["memory.auto-settings"]!({}), { learn: false, use: false });
    const opened = await reopened.hooks["agent.open.before"]!({ request: f.request }, f.environment);
    assert.deepEqual(opened.tools.map((tool: { name: string }) => tool.name), approvals);
    assert.match(opened.appendSystemPrompt[1], /Approved entry 5/);
    assert.equal((opened.appendSystemPrompt[1].match(/Approved entry/g) ?? []).length, 5);
    assert.doesNotMatch(opened.appendSystemPrompt[1], /Approved entry 0|Other host item|failing test/);
    assert.deepEqual(reopened.handlers["memory.auto-settings"]!({ use: true }), { learn: false, use: true });
    const newSession = await reopened.hooks["agent.open.before"]!({ request: f.request }, f.environment);
    const automatic = newSession.tools.find((tool: { name: string }) => tool.name === "memory_auto_lookup");
    assert.equal((await automatic.execute({ query: "failing test" }, f.environment)).structuredContent.memories.length, 1);
    assert.match(newSession.appendSystemPrompt.join("\n"), /failing test/);
  } finally { await reopened.cleanup?.(); }
});

test("Claude can learn and a new same-project workspace gets at most five relevant results", async (t) => {
  const f = await fixture(t);
  f.agent.provider = f.request.provider = "claude";
  const sentences = ["traces", "names", "locations", "commands", "stdout", "stderr"].map((noun) => `Include ${noun} in failure reports.`);
  for (const [i, sentence] of sentences.entries()) {
    f.agent.activeTurn = { turnId: `turn-${i}` };
    f.setUser(`앞으로 ${sentence}`);
    assert.equal(await f.learn(sentence, "preference", true), "suggested");
    assert.equal(f.card().resolve().status, "saved");
  }
  const next = interaction();
  next.agent.provider = next.request.provider = "claude";
  next.agent.id = next.handle.id = next.page.agentId = next.request.agentId = "agent-b";
  next.agent.workspaceId = next.handle.workspaceId = next.request.workspaceId = "new-workspace";
  next.setUser("Please check the failure report formatting.");
  const opened = await f.hooks["agent.open.before"]!({ request: next.request }, next.environment);
  const lookup = opened.tools.find((tool: { name: string }) => tool.name === "memory_auto_lookup");
  const { structuredContent } = await lookup.execute({ query: "failure reports" }, next.environment);
  assert.deepEqual(structuredContent.memories.map((row: { text: string }) => row.text), sentences.slice(1).reverse());
  const prompt = opened.appendSystemPrompt.join("\n");
  assert.match(prompt, /Include stderr/);
  assert.doesNotMatch(prompt, /Include traces/);
  assert.equal((prompt.match(/in failure reports\./g) ?? []).length, 5);
});

test("settings edits and deletions change automatic memories without new agent tools", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.learn(), "suggested");
  assert.equal(f.card().resolve().status, "saved");
  const listed = f.handlers["memory.search"]!({ kind: "auto", query: "failing test" });
  assert.equal(listed.total, 1);
  const { rowid, sourceHash, ...item } = listed.memories[0];
  assert.deepEqual(item, { kind: "auto", hostId: "host-a", scope: { kind: "host", id: "host-a" }, text: preference, category: "preference", startup: false, edited: false });
  const target = { kind: "auto", generation: listed.generation, rowid, hostId: item.hostId, scope: item.scope, expectedText: preference, expectedSourceHash: sourceHash };
  const edited = "Include the exact failing trace name in failure reports.";
  assert.equal(f.handlers["memory.edit"]!({ ...target, text: "Include the API key in failure reports." }).status, "invalid");
  assert.deepEqual(f.handlers["memory.edit"]!({ ...target, text: edited }), { status: "updated" });
  assert.deepEqual((await f.lookup("trace name")).map((row) => row.text), [edited]);
  assert.deepEqual(await f.lookup("test name"), []);
  const changed = f.handlers["memory.search"]!({ kind: "auto", query: "trace" }).memories[0];
  assert.equal(changed.edited, true);
  assert.ok((await f.open()).appendSystemPrompt.join("\n").includes(edited));
  assert.deepEqual((await f.open()).tools.map((tool: { name: string }) => tool.name), [...approvals, "memory_auto_lookup", "memory_auto_learn"]);
  assert.deepEqual(f.handlers["memory.delete"]!({ ...target, expectedText: preference }), { status: "conflict" });
  assert.deepEqual(f.handlers["memory.delete"]!({ ...target, expectedText: edited }), { status: "conflict" });
  assert.deepEqual(f.handlers["memory.delete"]!({ ...target, expectedText: edited, expectedSourceHash: changed.sourceHash }), { status: "deleted" });
  assert.deepEqual(await f.lookup("failure reports"), []);
  assert.ok(!(await f.open()).appendSystemPrompt.join("\n").includes(edited));
  f.agent.activeTurn = { turnId: "turn-relearn" };
  f.setUser(`For future work, ${preference}`);
  assert.equal(await f.learn(), "suggested");
  assert.equal(f.card().resolve().status, "saved");
  assert.deepEqual((await f.lookup()).map((row) => row.text), [preference]);
});

test("a same-turn relearn after deletion gets a new source so stale settings requests conflict", async (t) => {
  const f = await fixture(t);
  const styleText = "존댓말로 답해 주세요";
  f.setUser(`앞으로 ${styleText}`);
  assert.equal(await f.learn(styleText), "saved");
  const listed = f.handlers["memory.search"]!({ kind: "auto", query: "" });
  const { rowid, sourceHash, hostId, scope, text } = listed.memories[0];
  const target = { kind: "auto", generation: listed.generation, rowid, hostId, scope, expectedText: text, expectedSourceHash: sourceHash };
  assert.deepEqual(f.handlers["memory.delete"]!(target), { status: "deleted" });
  Object.assign(f.agent, { activeTurn: null });
  await f.hooks["agent.turn.after"]!({ agent: f.agent, turnId: "turn-a", outcome: { kind: "completed" } }, f.environment);
  const relearned = f.handlers["memory.search"]!({ kind: "auto", query: "" }).memories;
  assert.deepEqual(relearned.map((item: { rowid: number; text: string }) => [item.rowid, item.text]), [[rowid, styleText]]);
  assert.notEqual(relearned[0].sourceHash, sourceHash);
  assert.deepEqual(f.handlers["memory.edit"]!({ ...target, text: "공손하게 답해 주세요" }), { status: "conflict" });
  assert.deepEqual(f.handlers["memory.delete"]!(target), { status: "conflict" });
  f.agent.activeTurn = { turnId: "turn-a" };
  assert.deepEqual((await f.lookup("존댓말")).map((row) => row.text), [styleText]);
});

test("an agent can refine an explicit general preference into a confirmation card and after-turn hook does not duplicate or overwrite it", async (t) => {
  const f = await fixture(t);
  const raw = '앞으로 쉽게 설명해 드리겠습니다 이런 표현 쓰지 말것';
  const refined = '설명할 때 "쉽게 설명해 드리겠습니다" 같은 안내 표현을 사용하지 않음';
  f.setUser(raw);
  assert.deepEqual(await f.call("memory_auto_learn", { kind: "preference", text: refined }), { status: "skipped", reason: "suggest_required" });
  assert.equal(f.list("auto").total, 0);
  assert.equal(await f.learn(refined, "preference", true), "suggested");
  assert.equal(f.list("auto").total, 0);
  assert.equal(f.notices.length, 1);

  await f.complete(raw, "turn-a");
  assert.equal(f.notices.length, 1);
  assert.equal(f.list("auto").total, 0);

  const proposed = f.card();
  assert.equal(proposed.suggestion.origin, "directive-agent");
  assert.equal(proposed.suggestion.styleReview, undefined);
  assert.equal(proposed.suggestion.requestedScope, "host");
  assert.equal(proposed.suggestion.text, refined);
  assert.equal(proposed.resolve().status, "saved");
  assert.equal(f.list("auto").total, 1);
  assert.equal(f.list("auto").memories[0].text, refined);
  assert.ok((await f.open()).appendSystemPrompt.join("\n").includes(JSON.stringify(refined)));
  f.agent.activeTurn = { turnId: "turn-lookup" };
  f.setUser("저장된 지침 확인");
  assert.deepEqual((await f.lookup("안내 표현")).map((row) => row.text), [refined]);

  f.agent.activeTurn = { turnId: "turn-dup" };
  f.setUser(raw);
  assert.equal(await f.learn(refined, "preference", true), "duplicate");
  await f.complete(raw, "turn-dup");
  assert.equal(f.notices.length, 1);
});

test("explicit general preference cards respect scope, work with repeatMode off, bypass unsolicited limits, and fall back to an editable card without tool calls", async (t) => {
  const f = await fixture(t);
  f.rules({ repeatMode: "off" });
  const rawProject = '앞으로 이 프로젝트에서만 설명할 때 "초등학생도 이해하기 쉽게 정리" 이런 단어 쓰지 말것';
  const refinedProject = '설명할 때 "초등학생도 이해하기 쉽게 정리" 같은 명시적 표현을 사용하지 않음';
  f.setUser(rawProject);
  assert.equal(await f.learn(refinedProject, "preference", true), "suggested");
  const projectCard = f.card();
  assert.equal(projectCard.suggestion.origin, "directive-agent");
  assert.equal(projectCard.suggestion.requestedScope, "local");
  assert.equal(projectCard.suggestion.localKind, "project");
  assert.equal(projectCard.resolve("dismiss").status, "dismissed");
  assert.equal(f.list("auto").total, 0);

  await f.complete(rawProject, "turn-fallback");
  assert.equal(f.list("auto").total, 0);
  const fallbackCard = f.card();
  assert.equal(fallbackCard.suggestion.origin, "directive");
  assert.equal(fallbackCard.suggestion.styleReview, undefined);
  assert.equal(fallbackCard.suggestion.requestedScope, "local");
  assert.equal(fallbackCard.suggestion.text, '설명할 때 "초등학생도 이해하기 쉽게 정리" 이런 단어 쓰지 말것');
  assert.equal(fallbackCard.resolve("save", { text: refinedProject }).status, "saved");
  f.agent.activeTurn = { turnId: "turn-lookup" };
  f.setUser("저장된 지침 확인");
  assert.deepEqual((await f.lookup("명시적 표현")).map((row) => ({ text: row.text, scope: row.scope })), [{ text: refinedProject, scope: "project" }]);
});

test("refined preference cards reject unsafe or command rewrites, preserve style literal rules, and still trigger style overlap comparisons", async (t) => {
  const f = await fixture(t);
  f.setUser("앞으로 설명할 때 불필요한 서론은 생략해 줘");
  assert.deepEqual(await f.call("memory_auto_learn", { kind: "preference", text: "비밀번호는 로그에 적지 않음", suggest: true }), { status: "skipped", reason: "suggestion_filtered" });
  assert.deepEqual(await f.call("memory_auto_learn", { kind: "preference", text: "검증 시 `npm test`를 실행함", suggest: true }), { status: "skipped", reason: "procedure_required" });
  assert.deepEqual(await f.call("memory_auto_learn", { kind: "preference", text: "서론을 생략할까요?", suggest: true }), { status: "skipped", reason: "suggestion_filtered" });

  f.agent.activeTurn = { turnId: "style-turn" };
  f.setUser(directiveWithEnding);
  assert.deepEqual(await f.call("memory_auto_learn", { kind: "preference", text: "문장 끝에 추측 어미를 붙임", suggest: true }), { status: "skipped", reason: "suggestion_not_applicable" });

  await f.complete("앞으로 반말로", "base-style");
  await f.complete("앞으로 존댓말로", "overlap-style");
  const styleReviewCard = f.review();
  assert.equal(styleReviewCard.suggestion.styleReview, true);
  assert.equal(styleReviewCard.choose("dismiss").status, "dismissed");

  f.agent.activeTurn = { turnId: "refined-style" };
  f.setUser("앞으로 항상 정중하고 격식 있는 문체로 답변해 주세요");
  assert.equal(await f.learn("존댓말로", "preference", true), "suggested");
  const overlapCard = f.review();
  assert.equal(overlapCard.suggestion.origin, "directive-agent");
  assert.equal(overlapCard.suggestion.styleReview, undefined);
  assert.equal(overlapCard.suggestion.overlap?.existing[0]?.text, "반말로");
  assert.equal(overlapCard.choose("save").status, "saved");
  assert.match((await f.open()).appendSystemPrompt.join("\n"), /존댓말로/);
});

test("directive-agent cards do not consume the per-session unsolicited agent suggestion quota", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) {
    f.agent.activeTurn = { turnId: `dir-${i}` };
    f.setUser(`앞으로 보고서 항목 ${i}에는 원인 분석을 포함해 줘`);
    assert.equal(await f.learn(`보고서 항목 ${i}에 원인 분석을 포함함`, "preference", true), "suggested");
  }
  f.agent.activeTurn = { turnId: "unsolicited-1" };
  f.page.entries = [
    f.entry({ type: "user_message", text: "코드 리뷰는 요약부터 해줘", clientMessageId: "c-earlier" }, 1, "earlier"),
    f.entry({ type: "user_message", text: "이번에도 요약부터 알려줘", clientMessageId: "c-now" }, 2, "unsolicited-1"),
  ];
  assert.equal(await f.learn("코드 리뷰는 요약부터 작성함", "preference", true), "suggested");
  const unsolicitedCard = f.card();
  assert.equal(unsolicitedCard.suggestion.origin, "agent");
});

test("agent open system prompt guides refined preference cards only when memory_auto_learn is attached", async (t) => {
  const f = await fixture(t);
  const openWith = (caps: object) => f.hooks["agent.open.before"]!({
    request: { ...f.request, reason: "create", capabilities: { ...capabilities, ...caps } },
  }, f.environment);
  const withTool = (await openWith({})).appendSystemPrompt.join("\n");
  assert.match(withTool, /rewrite it into one clear, concise instruction/);
  assert.match(withTool, /memory_auto_learn/);
  const withoutTool = (await openWith({ disabledTools: ["memory_auto_learn"] })).appendSystemPrompt.join("\n");
  assert.doesNotMatch(withoutTool, /memory_auto_learn/);
  assert.match(withoutTool, /Explicit general preferences require confirmation on a chat card/);
});

test("requests sent by /recap are never learned or suggested, while the same text typed by the user still repeats", async (t) => {
  const f = await fixture(t);
  const text = "이 대화의 작업 맥락을 간결하게 정리해 주세요";
  async function repeat(prefix: string) {
    for (let i = 0; i < 3; i++) {
      const turnId = `${prefix}turn-${i}`;
      f.page.entries = [f.entry({ type: "user_message", text, clientMessageId: `${prefix}${i}` }, 1, turnId)];
      Object.assign(f.agent, { activeTurn: { turnId } });
      if (prefix) assert.deepEqual(await f.call("memory_auto_learn", { kind: "preference", text, suggest: true }), { status: "skipped", reason: "recap_request" });
      Object.assign(f.agent, { activeTurn: null });
      await f.hooks["agent.turn.after"]!({ agent: f.agent, turnId, outcome: { kind: "completed" } }, f.environment);
    }
  }
  await repeat(RECAP_REQUEST_PREFIX);
  assert.equal(f.notices.length, 0);
  assert.equal(f.list("auto").total, 0);
  await repeat("");
  assert.equal(f.notices.length, 1);
  assert.equal(f.card().suggestion.text, text);
});

test("an earlier /recap turn is not evidence that a preference was requested before", async (t) => {
  const f = await fixture(t);
  f.agent.activeTurn = { turnId: "turn-now" };
  const turns = (clientMessageId: string, earlier: string, now: string) => {
    f.page.entries = [
      f.entry({ type: "user_message", text: earlier, clientMessageId }, 1, "turn-earlier"),
      f.entry({ type: "user_message", text: now, clientMessageId: "c-now" }, 2, "turn-now"),
    ];
  };
  const suggestion = { kind: "preference", text: "코드 리뷰는 요약부터 작성함", suggest: true };
  const refused = { status: "skipped", reason: "no_earlier_request" };
  turns(`${RECAP_REQUEST_PREFIX}1-abc`, "코드 리뷰는 요약부터 해줘", "이번에도 요약부터 알려줘");
  assert.deepEqual(await f.call("memory_auto_learn", suggestion), refused);
  turns(`${RECAP_REQUEST_PREFIX}1-abc`, `I prefer ${preference}`, `My preference is ${preference}`);
  assert.deepEqual(await f.call("memory_auto_learn", { kind: "preference", text: preference }), refused);
  assert.equal(f.notices.length, 0);
  turns("c-earlier", "코드 리뷰는 요약부터 해줘", "이번에도 요약부터 알려줘");
  assert.equal((await f.call("memory_auto_learn", suggestion) as { status: string }).status, "suggested");
});
