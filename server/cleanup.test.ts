import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { contributeMemory } from "../index.server.ts";
import { memoryCleanup, memoryCleanupList, type MemoryChangeView, type MemoryCleanupState } from "../shared/contracts.ts";
import { defaultRecapSettings, RECAP_HELPER_LABEL, RECAP_HELPER_PURPOSE } from "../shared/recaps.ts";
import { normalized } from "./auto-memory.ts";
import { parseCleanupOutput, registerCleanup } from "./cleanup.ts";
import { MemoryService, type CleanupRow } from "./memory.ts";
import { createRecapSummarizer, MAX_INPUT_CHARS, type HelperTask, type RunHelperTask } from "./recap-helper.ts";
import { redactRecapText, safeRecapText } from "./recaps.ts";

const day = 86_400_000;
type Sent = { id: string; collection: string; text: string };

function fixture(t: TestContext, options: { resultTtlMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-cleanup-"));
  const path = join(dir, "memory.sqlite");
  const configPath = join(dir, "settings.json");
  const handlers: Record<string, (...args: any[]) => any> = {};
  const server = { handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; } } as unknown as PluginServerContext;
  const state = {
    clock: Date.UTC(2026, 0, 5), host: "host-a", projects: ["project-a"], prompts: [] as string[],
    reply: (_items: Sent[]): object[] => [], duringRun: async (_signal: AbortSignal) => {}, onProjects: () => {}, onHelper: () => {},
  };
  const memory = new MemoryService();
  memory.configure(path, undefined, state.clock);
  const runTask: RunHelperTask = async (task, _paseo, signal) => {
    // The real helper creates its workspace and agent before this last check.
    state.onHelper();
    await task.beforeSend();
    state.prompts.push(task.prompt);
    await state.duringRun(signal);
    return { value: task.parse(JSON.stringify({ groups: state.reply(JSON.parse(task.prompt.split("\n").at(-1)!) as Sent[]) })), cleanupError: null };
  };
  const cleanup = registerCleanup(server, { memory, configPath, runTask, now: () => state.clock, ...options });
  t.after(() => { cleanup.dispose(); memory.close(); rmSync(dir, { recursive: true, force: true }); });
  // Recaps themselves stay off.
  const recaps = { ...defaultRecapSettings, customModel: true, provider: "claude", model: "haiku" };
  const configure = (changes: object = {}) => writeFileSync(configPath, JSON.stringify({ management: { chatEdits: false, cleanup: true }, recaps, ...changes }));
  configure();
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: state.host } }) },
    projects: { list: async () => { state.onProjects(); return { projects: state.projects.map((projectId) => ({ projectId })) }; } },
  };
  const request = async (input: object): Promise<MemoryCleanupState> => memoryCleanup.output.parse(await handlers["memory.cleanup"]!(memoryCleanup.input.parse(input), { paseo }));
  const start = (changes: object = {}) => request({ action: "start", generation: memory.database()!.generation, scope: { kind: "host" }, helper: { projectId: "project-a" }, ...changes });
  async function finish() {
    for (let i = 0; i < 200; i++) {
      const current = await request({ action: "status" });
      if (current.state !== "running") return current;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail("The cleanup did not finish.");
  }
  async function run(changes: object = {}) {
    await start(changes);
    const result = await finish();
    assert.ok(result.state === "done", JSON.stringify(result));
    return result;
  }
  function write<T>(action: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(path);
    try { return action(db); } finally { db.close(); }
  }
  const save = (text: string, kind = "preference", scope = { kind: "host", id: "host-a" }) =>
    write((db) => db.prepare("INSERT INTO auto_memories VALUES ('host-a', ?, ?, ?, ?, ?, ?)").run(scope.kind, scope.id, kind, text, normalized(text), "{}"));
  const approve = (id: string, text: string, source: object | string = {}, scope = { kind: "host", id: "host-a" }) =>
    write((db) => db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, '')").run(id, text, scope.kind, scope.id, typeof source === "string" ? source : JSON.stringify(source)));
  const list = async (scope: object = { kind: "host" }) =>
    memoryCleanupList.output.parse(await handlers["memory.cleanup.list"]!(memoryCleanupList.input.parse({ scope }), { paseo }));
  async function proposals(scope?: object) {
    const { requestIds } = await list(scope);
    return requestIds.map((id) => memory.getChangeRequest(id, state.host, undefined, state.clock).request!);
  }
  const accept = (request: MemoryChangeView) => {
    const targets = request.targets.map(({ position, text, sourceHash }) => ({ position, expectedText: text, expectedSourceHash: sourceHash }));
    const update = request.kind === "decay" ? undefined : { ...targets[0]!, text: request.proposedText };
    return memory.resolveChange({ action: "apply", generation: memory.database()!.generation, requestId: request.id, revision: request.revision,
      remove: update ? targets.slice(1) : targets, update }, state.host, state.clock);
  };
  // Makes every stored memory old enough to be reported as unused.
  async function age() {
    await run({ helper: null });
    for (const collection of ["auto", "approved"]) activeDays(collection, 40, Math.floor((state.clock - Date.UTC(2026, 0, 5)) / day) + 1);
    state.clock += 91 * day;
  }
  const lookupAuto = (query: string) => memory.lookupAuto("host-a", { kind: "host", id: "host-a" }, query, undefined, { hostId: "host-a", agentId: "a", turnId: `t${state.clock}`, now: state.clock });
  const dismiss = (request: { id: string; revision: number }) =>
    memory.resolveChange({ action: "dismiss", generation: memory.database()!.generation, requestId: request.id, revision: request.revision }, state.host, state.clock);
  // Marks days on which agents looked up other memories.
  const activeDays = (collection: string, count: number, from = 1) => write((db) => {
    for (let i = from; i < from + count; i++) db.prepare("INSERT OR IGNORE INTO memory_usage_days VALUES (?, 'host-a', ?)").run(collection, Math.floor(Date.UTC(2026, 0, 5) / day) + i);
  });
  return { dir, path, configPath, memory, cleanup, state, recaps, configure, request, start, finish, run, write, save, approve, list, proposals, accept, age, lookupAuto, dismiss, activeDays };
}

const merge = (ids: string[], text = "Report the test name", extra: object = {}) => ({ type: "merge", ids, text, reason: "Same rule", ...extra });

test("the model output must be the exact JSON shape, and groups that break a rule are dropped", () => {
  const row = (text: string, changes: Partial<CleanupRow> = {}): CleanupRow =>
    ({ collection: "auto", key: text, scope: { kind: "host", id: "h" }, text, source: "{}", kind: "preference", pinned: false, style: false, idle: false, ...changes });
  const items = new Map([
    ["m1", row("one")], ["m2", row("two")], ["m3", row("three", { collection: "approved" })], ["m4", row("four", { collection: "approved", pinned: true })],
    ["m5", row("five", { collection: "approved", pinned: true })], ["m6", row("six", { scope: { kind: "project", id: "p" } })],
  ]);
  const parse = (...groups: object[]) => parseCleanupOutput(JSON.stringify({ groups }), items);
  const kept = (...groups: object[]) => parse(...groups).map(({ kind, targets }) => [kind, ...targets.map(({ text }) => text)]);
  assert.deepEqual(kept(merge(["m2", "m1"]), { ...merge(["m3", "m4"]), type: "contradiction" }), [["merge", "one", "two"], ["contradiction", "four", "three"]]);
  for (const group of [merge(["m1"]), merge(["m1", "m9"]), merge(["m1", "m1"]), merge(["m1", "m3"]), merge(["m1", "m6"]), merge(["m4", "m5"]), merge(["m1", "m2"], " "),
    merge(["m1", "m2"], "password: hunter2"), merge(["m1", "m2"], "ok", { reason: "see a@example.com" }), merge(["m1", "m2"], "ok", { extra: 1 }), merge(["m1", "m2"], "ok", { type: "delete" }),
    merge(["m1", "m2", "m3", "m4", "m5", "m6"])]) assert.deepEqual(parse(group), [], JSON.stringify(group));
  assert.deepEqual(parse(merge(["m1", "m2"]), merge(["m2", "m1"])), []);
  assert.deepEqual(parse(...Array.from({ length: 10 }, () => merge(["m8", "m9"])), merge(["m1", "m2"])), []);
  assert.equal(parse(merge(["m1", "m2"], "가".repeat(240))).length, 1);
  assert.deepEqual(parse(merge(["m1", "m2"], "가".repeat(241))), []);
  assert.deepEqual(parse(merge(["m1", "m2"], "😀".repeat(121))), []);
  assert.equal(parseCleanupOutput('```json\n{"groups":[]}\n```', items).length, 0);
  for (const raw of ["", "nothing found", "[]", '{"groups":{}}', '{"groups":[],"note":"x"}']) assert.throws(() => parseCleanupOutput(raw, items), /helper model/, raw);
});

test("the model sees only aliases and safe wording, exclusions are counted, and nothing changes without approval", async (t) => {
  const f = fixture(t);
  f.save("Report the failing test name");
  f.save("Include the failing test name");
  f.save("Reply to dev@example.com");
  f.save("존댓말로");
  f.save("Verify with `npm test`", "procedure");
  f.approve("approved-id-1", "Keep commits small", { context: { serverId: "secret-host" } });
  f.approve("approved-id-2", "Keep commits short");
  f.approve("approved-id-3", "x".repeat(321));
  f.state.reply = (items) => [merge(items.filter(({ collection }) => collection === "auto").map(({ id }) => id), "Report the exact failing test name")];
  const result = await f.run();
  assert.deepEqual({ ...result, jobId: "" }, { state: "done", jobId: "", decay: 0, ai: 1, excluded: { unowned: 0, sensitive: 2, unsupported: 2, overBudget: 0 }, aiError: null, cleanupError: null });
  const [prompt] = f.state.prompts;
  assert.doesNotMatch(prompt!, /approved-id|secret-host|host-a|example\.com|존댓말|npm test|xxx/);
  assert.deepEqual((JSON.parse(prompt!.split("\n").at(-1)!) as Sent[]).map(({ id, collection, text }) => [id, collection, text]), [
    ["m1", "approved", "Keep commits short"], ["m2", "auto", "Include the failing test name"], ["m3", "approved", "Keep commits small"], ["m4", "auto", "Report the failing test name"],
  ]);
  const [request] = await f.proposals();
  assert.deepEqual([request?.kind, request?.proposedText, request?.targets.map(({ text }) => text)],
    ["merge", "Report the exact failing test name", ["Include the failing test name", "Report the failing test name"]]);
  assert.equal(f.memory.search("auto", "").total, 5);
  assert.equal(f.memory.search("approved", "").total, 3);
  // Preparing and showing proposals is not use.
  assert.equal(f.write((db) => db.prepare("SELECT count(*) AS n FROM memory_usage WHERE hit_count > 0").get()?.n), 0);
});

test("only the chosen scope is read, and approved memories need a record of this host", async (t) => {
  const f = fixture(t);
  const project = { kind: "project", id: "project-a" };
  const from = (serverId: string) => ({ verification: "native-question-response", context: { serverId } });
  f.approve("own", "Own project rule", from("host-a"), project);
  f.approve("edited", "Edited project rule", { verification: "settings-edit", original: JSON.stringify(from("host-a")) }, project);
  f.approve("foreign", "Foreign project rule", from("host-b"), project);
  f.approve("created", "Unknown project rule", { verification: "settings-create" }, project);
  f.approve("legacy", "Legacy project rule", "legacy", project);
  f.approve("host", "Host rule");
  f.save("Host automatic rule");
  const { excluded } = await f.run({ scope: project });
  assert.equal(excluded.unowned, 3);
  assert.deepEqual((JSON.parse(f.state.prompts[0]!.split("\n").at(-1)!) as Sent[]).map(({ text }) => text), ["Edited project rule", "Own project rule"]);
});

test("the request stays within 60 memories and the character limit", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 70; i++) f.save(`Rule ${i} ${'"quoted" '.repeat(33)}`);
  const long = await f.run();
  const sent = () => JSON.parse(f.state.prompts.at(-1)!.split("\n").at(-1)!) as Sent[];
  assert.ok(f.state.prompts[0]!.length <= MAX_INPUT_CHARS && f.state.prompts[0]!.length > MAX_INPUT_CHARS - 500);
  assert.equal(long.excluded.overBudget, 70 - sent().length);
  f.write((db) => db.exec("DELETE FROM auto_memories"));
  for (let i = 0; i < 70; i++) f.save(`Rule ${i}`);
  assert.equal((await f.run()).excluded.overBudget, 10);
  assert.deepEqual([sent().length, sent()[0]?.text], [60, "Rule 69"]);
});

test("a dismissed proposal stays away for 90 days, and a waiting one is not repeated", async (t) => {
  const f = fixture(t);
  f.save("Report the failing test name");
  f.save("Include the failing test name");
  f.state.reply = (items) => [merge(items.map(({ id }) => id), `Text ${f.state.prompts.length}`)];
  assert.equal((await f.run()).ai, 1);
  assert.equal((await f.run()).ai, 0);
  assert.equal(f.dismiss((await f.proposals())[0]!).status, "dismissed");
  f.state.clock += 89 * day;
  assert.equal((await f.run()).ai, 0);
  f.state.clock += 2 * day;
  assert.equal((await f.run()).ai, 1);
  f.state.clock += 7 * day;
  assert.deepEqual(await f.proposals(), []);
  assert.equal((await f.run()).ai, 1);
});

test("unused memories need 90 days without use and 30 later active days, and are found without a model", async (t) => {
  const f = fixture(t);
  f.save("Old automatic rule");
  f.save("존댓말로");
  f.approve("old", "Old approved rule");
  f.approve("pinned", "Pinned rule", { verification: "settings-create" });
  f.write((db) => db.exec("INSERT INTO startup_pins VALUES ('pinned')"));
  // The first run starts the observation of rows written after the database was opened.
  assert.equal((await f.run({ helper: null })).decay, 0);
  f.activeDays("auto", 29);
  f.activeDays("approved", 29);
  f.state.clock += 90 * day - 1;
  assert.equal((await f.run({ helper: null })).decay, 0);
  f.state.clock += 1;
  assert.equal((await f.run({ helper: null })).decay, 0);
  f.activeDays("auto", 1, 30);
  assert.equal((await f.run({ helper: null })).decay, 1);
  f.activeDays("approved", 1, 30);
  assert.equal((await f.run({ helper: null })).decay, 1);
  assert.deepEqual((await f.proposals()).map(({ kind, targets }) => [kind, targets[0]?.text]).sort(), [["decay", "Old approved rule"], ["decay", "Old automatic rule"]]);
  assert.equal(f.state.prompts.length, 0);

  // Use restarts the period.
  f.save("Used rule");
  f.memory.lookupAuto("host-a", { kind: "host", id: "host-a" }, "used", undefined, { hostId: "host-a", agentId: "a", turnId: "t", now: f.state.clock });
  f.memory.configure(f.path, undefined, f.state.clock);
  f.state.clock += 60 * day;
  assert.equal(f.memory.cleanupRows(f.memory.database()!.generation, "host-a", { kind: "host", id: "host-a" }, f.state.clock).status, "ready");
  assert.equal((await f.run({ helper: null })).decay, 2);
  assert.ok(!(await f.proposals()).some(({ targets }) => targets[0]?.text === "Used rule"));
});

test("memories currently delivered at startup are never reported as unused", async (t) => {
  const f = fixture(t);
  const source = JSON.stringify({ format: "paseo-smem-auto" });
  for (let i = 0; i < 7; i++) f.save(`Startup rule ${i}`);
  f.write((db) => {
    db.prepare("UPDATE auto_memories SET source = ?").run(source);
    db.exec("INSERT INTO confirmations VALUES ('c', '{}')");
    for (let i = 0; i < 7; i++) db.prepare("INSERT INTO memories VALUES (?, ?, 'host', 'host-a', ?, 'c')").run(`a${i}`, `Approved rule ${i}`, JSON.stringify({ verification: "native-question-response", evidence: ["e"] }));
  });
  await f.run({ helper: null });
  f.activeDays("auto", 40);
  f.activeDays("approved", 40);
  f.state.clock += 100 * day;
  assert.equal((await f.run({ helper: null })).decay, 4);
  assert.deepEqual((await f.proposals()).map(({ targets }) => targets[0]?.text).sort(), ["Approved rule 0", "Approved rule 1", "Startup rule 0", "Startup rule 1"]);
});

test("a memory looked up a moment ago is not unused, even while its count cannot be written", async (t) => {
  const f = fixture(t);
  f.save("Old rule");
  f.save("Fresh rule");
  await f.age();
  const { usage } = f.memory.database()!;
  // Another connection holds the write lock whenever the counts are due, and releases it right after.
  const { flush } = usage;
  let blocked = 0;
  usage.flush = () => {
    const other = new DatabaseSync(f.path);
    try { other.exec("BEGIN IMMEDIATE"); flush.call(usage); other.exec("ROLLBACK"); blocked++; } finally { other.close(); }
  };
  assert.equal(f.lookupAuto("fresh").length, 1);
  assert.equal((await f.run({ helper: null })).decay, 1);
  assert.deepEqual((await f.proposals()).map(({ targets }) => targets[0]?.text), ["Old rule"]);
  // The same applies when a card is confirmed.
  assert.equal(f.lookupAuto("old").length, 1);
  assert.equal(f.accept((await f.proposals())[0]!).status, "conflict");
  assert.equal(blocked, 2);
  assert.equal(f.write((db) => db.prepare("SELECT count(*) AS n FROM memory_usage WHERE hit_count > 0").get()?.n), 0);
  usage.flush = flush;
});

test("an unused-memory card is rejected once its memory was used, pinned or became part of startup", async (t) => {
  for (const change of ["none", "used", "pinned", "startup"]) {
    const f = fixture(t);
    f.approve("old", "Old rule", { verification: "settings-create" });
    f.save("Old automatic rule");
    await f.age();
    assert.equal((await f.run({ helper: null })).decay, 2);
    const [automatic, approved] = (await f.proposals()).sort((a, b) => a.targets[0]!.collection === "auto" ? -1 : 1);
    if (change === "used") {
      f.lookupAuto("old");
      f.memory.lookup([{ kind: "host", id: "host-a" }], { usage: { hostId: "host-a", agentId: "a", turnId: "t", now: f.state.clock } });
    }
    if (change === "pinned") f.write((db) => db.exec("INSERT INTO startup_pins VALUES ('old')"));
    if (change === "startup") {
      // Startup selection depends on other rows and settings, not only on the text and source of this one.
      f.write((db) => db.exec("INSERT INTO confirmations VALUES ('', '{}')"));
      f.write((db) => db.prepare("UPDATE auto_memories SET source = ?").run(JSON.stringify({ format: "paseo-smem-auto" })));
    }
    const expected = change === "none" ? "applied" : "conflict";
    if (change !== "pinned") assert.equal(f.accept(automatic!).status, expected, change);
    if (change !== "startup") assert.equal(f.accept(approved!).status, expected, change);
    if (change === "used" || change === "pinned") {
      const view = f.memory.getChangeRequest(approved!.id, "host-a", undefined, f.state.clock).request!;
      assert.deepEqual([view.status, view.targets[0]?.available], ["pending", false]);
    }
    if (change !== "none") assert.equal(f.memory.search("approved", "").total, 1);
  }
});

test("pins that change during or after the review never lead to deleting a pinned memory", async (t) => {
  const f = fixture(t);
  const created = { verification: "settings-create" };
  const pin = (...ids: string[]) => f.write((db) => { db.exec("DELETE FROM startup_pins"); for (const id of ids) db.prepare("INSERT INTO startup_pins VALUES (?)").run(id); });
  for (const id of ["one", "two"]) f.approve(id, `Rule ${id}`, created);
  f.state.reply = (items) => [merge(items.map(({ id }) => id))];
  f.state.duringRun = async () => pin("one", "two");
  assert.equal((await f.run()).ai, 0);
  // One pinned memory becomes the one to keep, even though the other is newer.
  pin();
  f.state.duringRun = async () => pin("one");
  assert.equal((await f.run()).ai, 1);
  const [request] = await f.proposals();
  assert.deepEqual(request?.targets.map(({ text, pinned }) => [text, pinned]), [["Rule one", true], ["Rule two", false]]);
  for (const ids of [["one", "two"], ["two"], []]) {
    pin(...ids);
    assert.deepEqual(f.accept(request!), { status: "conflict" }, ids.join());
  }
  assert.equal(f.memory.search("approved", "").total, 2);
  pin("one");
  assert.equal(f.accept(request!).status, "applied");
});

test("nothing is sent when a memory or the model changes while the project or the helper is being prepared", async (t) => {
  const edit = (sql: string) => (f: ReturnType<typeof fixture>) => f.write((db) => db.exec(sql));
  for (const hook of ["onProjects", "onHelper"] as const) {
    for (const [change, message] of [
      [edit("DELETE FROM auto_memories WHERE text = 'Rule one'"), /nothing was sent/],
      [edit("UPDATE auto_memories SET text = 'Rule 1', normalized = 'rule 1' WHERE text = 'Rule one'"), /nothing was sent/],
      [edit("UPDATE auto_memories SET kind = 'procedure' WHERE text = 'Rule one'"), /nothing was sent/],
      [edit("UPDATE memories SET source = '{\"context\":{\"serverId\":\"host-b\"}}' WHERE id = 'a'"), /nothing was sent/],
      [(f) => f.configure({ recaps: { ...f.recaps, model: "other" } }), /model changed/],
      [(f) => f.configure({ recaps: { ...f.recaps, disableThinking: !f.recaps.disableThinking } }), /model changed/],
      [(f) => f.configure({ recaps: { ...f.recaps, thinkingOptionId: "high" } }), /model changed/],
    ] as [(f: ReturnType<typeof fixture>) => void, RegExp][]) {
      const f = fixture(t);
      const project = { kind: "project", id: "project-a" };
      for (const text of ["Rule one", "Rule two"]) f.save(text, "preference", project);
      for (const id of ["a", "b"]) f.approve(id, `Approved ${id}`, { context: { serverId: "host-a" } }, project);
      f.state[hook] = () => change(f);
      assert.match((await f.run({ scope: project })).aiError!, message);
      assert.equal(f.state.prompts.length, 0, hook);
    }
  }
});

test("changing how the model runs in settings cancels a waiting review, even when it is changed back", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-cleanup-"));
  const handlers: Record<string, (...args: any[]) => any> = {};
  const server = { addHook: () => {}, handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; } } as unknown as PluginServerContext;
  const close = contributeMemory(server, join(dir, "settings.json"));
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
  handlers["memory.database"]!({ path: join(dir, "memory.sqlite") });
  handlers["memory.management-settings"]!({ cleanup: true });
  handlers["memory.recap-settings"]!({ customModel: true, provider: "claude", model: "haiku" });
  const waiting: (() => void)[] = [];
  let created = 0;
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "host-a" } }) },
    projects: { list: () => new Promise((resolve) => { waiting.push(() => resolve({ projects: [{ projectId: "p" }] })); }) },
    workspaces: { create: async () => { created++; throw new Error("not expected"); } },
    providers: { snapshot: async () => ({ entries: [] }) },
  };
  const { generation } = handlers["memory.status"]!({});
  for (const text of ["Rule one", "Rule two"]) await handlers["memory.create"]!({ generation, scope: { kind: "host" }, text, pin: false }, { paseo });
  const cleanup = (input: object) => handlers["memory.cleanup"]!(input, { paseo });
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200 && !await check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(await check());
  };
  for (const [changed, original] of [[{ thinkingOptionId: "high" }, { thinkingOptionId: "" }], [{ disableThinking: false }, { disableThinking: true }]]) {
    assert.equal((await cleanup({ action: "start", generation, scope: { kind: "host" }, helper: { projectId: "p" } })).state, "running");
    await until(() => waiting.length === 1);
    handlers["memory.recap-settings"]!(changed);
    handlers["memory.recap-settings"]!(original);
    waiting.pop()!();
    await until(async () => (await cleanup({ action: "status" })).state !== "running");
    assert.match((await cleanup({ action: "status" })).aiError, /canceled/, JSON.stringify(changed));
  }
  // The same holds while the start request still waits for the host, before there is a job to cancel.
  for (const [name, changed, original] of [["memory.recap-settings", { model: "other" }, { model: "haiku" }], ["memory.management-settings", { cleanup: false }, { cleanup: true }]] as const) {
    const { list } = paseo.hosts;
    let answer = () => {};
    paseo.hosts.list = () => new Promise((resolve) => { answer = () => resolve({ self: { serverId: "host-a" } }); });
    const starting = cleanup({ action: "start", generation, scope: { kind: "host" }, helper: { projectId: "p" } });
    paseo.hosts.list = list;
    handlers[name]!(changed);
    handlers[name]!(original);
    answer();
    assert.deepEqual(await starting, { state: "error", error: "The settings changed. Try again." }, name);
    assert.equal(waiting.length, 0);
  }
  assert.equal(created, 0);
});

test("a command in the middle of an approved memory marks a procedure, but ordinary words and automatic memories stay", async (t) => {
  const f = fixture(t);
  const commands = ["검증할 때 cargo test 명령을 실행하세요", "작업 전에 git status 결과를 확인하세요", "Before a release run `make deploy` twice", "커밋 전에 'npm run lint' 확인", "릴리스 전에 make all 명령을 실행하세요",
    "Run make all before a release", "Release only after `make all` passes"];
  const ordinary = ["Always make sure tests pass", "Please make all commit messages concise", "Please go through every failure", "디지털 문서는 짧게 쓰기"];
  commands.forEach((text, i) => f.approve(`c${i}`, text));
  ordinary.forEach((text, i) => f.approve(`o${i}`, text));
  // Automatic memories have their own kind. A single one would have nothing to be compared with.
  f.save(commands[0]!);
  f.save(commands[1]!);
  const { excluded } = await f.run();
  assert.equal(excluded.unsupported, commands.length);
  const sent = (JSON.parse(f.state.prompts[0]!.split("\n").at(-1)!) as Sent[]).map(({ collection, text }) => `${collection}:${text}`);
  assert.deepEqual(sent.sort(), [...ordinary.map((text) => `approved:${text}`), `auto:${commands[0]}`, `auto:${commands[1]}`].sort());
});

test("approved memories that describe commands and values assigned to pwd are not sent", async (t) => {
  const f = fixture(t);
  f.approve("p1", "검증은 `npm test`로 실행하세요");
  f.approve("p2", "git status 결과를 먼저 확인");
  f.approve("s1", "DB 로그인 PWD=example123");
  f.approve("k1", "작업 전에 pwd 명령으로 위치를 확인");
  f.approve("k2", "커밋 메시지는 짧게 쓰기");
  const { excluded } = await f.run();
  assert.deepEqual([excluded.unsupported, excluded.sensitive], [2, 1]);
  assert.doesNotMatch(f.state.prompts[0]!, /npm test|git status|example123/);
  assert.match(f.state.prompts[0]!, /pwd 명령으로/);
  for (const text of ["DB_PWD: hunter2", 'pwd = "a b"', '{"pwd":"x"}']) {
    assert.equal(safeRecapText(text), false, text);
    assert.doesNotMatch(redactRecapText(text), /hunter2|a b|"x"/);
  }
});

test("waiting proposals are listed per scope, and other scopes are still counted", async (t) => {
  const f = fixture(t);
  const [a, b] = ["project-a", "project-b"].map((id) => ({ kind: "project", id }));
  for (const scope of [a!, b!]) for (const text of ["Rule one", "Rule two"]) f.save(text, "preference", scope);
  f.state.reply = (items) => [merge(items.map(({ id }) => id))];
  await f.run({ scope: a });
  await f.run({ scope: b });
  assert.deepEqual(await f.list(), { ...await f.list(), total: 0, requestIds: [], others: [{ scope: a, count: 1 }, { scope: b, count: 1 }] });
  const listed = await f.list(b);
  assert.deepEqual([listed.total, listed.others], [1, [{ scope: a, count: 1 }]]);
  assert.deepEqual((await f.proposals(b)).flatMap(({ targets }) => targets.map(({ scope }) => scope)), [b, b]);
});

test("the limit of 20 unused memories counts only new proposals", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 25; i++) f.save(`Rule ${i}`);
  await f.age();
  assert.equal((await f.run({ helper: null })).decay, 20);
  for (const request of (await f.proposals()).slice(0, 10)) f.dismiss(request);
  assert.equal((await f.run({ helper: null })).decay, 5);
  assert.equal((await f.run({ helper: null })).decay, 0);
});

test("dismissing an unused memory does not silence a new one with the same text", async (t) => {
  const f = fixture(t);
  f.approve("first", "Same rule");
  await f.age();
  assert.equal((await f.run({ helper: null })).decay, 1);
  f.dismiss((await f.proposals())[0]!);
  assert.equal((await f.run({ helper: null })).decay, 0);
  f.write((db) => db.exec("DELETE FROM memories"));
  f.approve("second", "Same rule");
  f.write((db) => db.prepare("INSERT INTO memory_usage (collection, item_key, first_seen_at_ms) VALUES ('approved', 'second', ?)").run(Date.UTC(2026, 0, 5)));
  assert.equal((await f.run({ helper: null })).decay, 1);
});

test("the AI review needs an existing project and a chosen model, and local proposals survive its failure", async (t) => {
  const f = fixture(t);
  f.save("Old rule");
  f.save("Other rule");
  await f.run({ helper: null });
  f.activeDays("auto", 30);
  f.state.clock += 90 * day;
  f.state.projects = [];
  const missing = await f.run();
  assert.equal(missing.decay, 2);
  assert.match(missing.aiError!, /project is no longer available/);
  f.state.projects = ["project-a"];
  f.configure({ recaps: { ...f.recaps, customModel: false } });
  assert.match((await f.run()).aiError!, /Choose a subscription CLI provider and model/);
  assert.equal(f.state.prompts.length, 0);
  f.configure();
  f.state.reply = () => { throw new Error("model failed"); };
  assert.match((await f.run()).aiError!, /model failed/);
});

test("a setting, model, database or memory that changes during the review discards the result", async (t) => {
  const f = fixture(t);
  const reply = (items: Sent[]) => [merge(items.slice(0, 2).map(({ id }) => id)), merge(items.slice(2, 4).map(({ id }) => id), "Other text")];
  f.state.reply = reply;
  for (const text of ["Rule one", "Rule two", "Rule three", "Rule four"]) f.save(text);
  for (const [change, message] of [
    [() => f.configure({ management: { chatEdits: false, cleanup: false } }), /turned off/],
    [() => f.configure({ recaps: { ...f.recaps, model: "other" } }), /model changed/],
    [() => f.memory.configure(f.path, undefined, f.state.clock), /database changed/],
  ] as const) {
    f.configure();
    f.state.duringRun = async () => { change(); };
    assert.match((await f.run()).aiError!, message);
    assert.deepEqual(await f.proposals(), []);
  }
  f.configure();
  f.state.duringRun = async () => { f.write((db) => db.exec("UPDATE auto_memories SET text = 'Edited', normalized = 'edited' WHERE text = 'Rule one'")); };
  assert.equal((await f.run()).ai, 1);
  assert.deepEqual((await f.proposals())[0]?.targets.map(({ text }) => text), ["Rule four", "Rule three"]);
});

test("cleanup is off by default, runs once per host, can be canceled, and forgets old results", async (t) => {
  const f = fixture(t, { resultTtlMs: 40 });
  f.save("Rule one");
  f.save("Rule two");
  f.configure({ management: undefined });
  const off = await f.start();
  assert.ok(off.state === "error" && /turned off/.test(off.error));
  f.configure();
  const stale = await f.start({ generation: "stale" });
  assert.ok(stale.state === "error" && /database changed/.test(stale.error));
  assert.deepEqual(await f.request({ action: "status" }), { state: "idle" });

  let aborted = false;
  f.state.duringRun = (signal) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => { aborted = true; reject(new Error("stopped")); }); });
  const first = await f.start();
  assert.ok(first.state === "running");
  assert.deepEqual(await f.start(), first);
  assert.deepEqual(await f.request({ action: "cancel", jobId: "other" }), { state: "idle" });
  assert.deepEqual(await f.request({ action: "status" }), first);
  f.state.host = "host-b";
  assert.deepEqual(await f.request({ action: "cancel", jobId: first.jobId }), { state: "idle" });
  f.state.host = "host-a";
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(aborted, false);
  assert.deepEqual(await f.request({ action: "cancel", jobId: first.jobId }), { state: "idle" });
  assert.equal(aborted, true);
  assert.deepEqual(await f.request({ action: "status" }), { state: "idle" });

  f.state.duringRun = async () => {};
  await f.run();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(await f.request({ action: "status" }), { state: "idle" });

  // Shutting down aborts the work before the database closes, and the late result is ignored.
  let release = () => {};
  f.state.reply = (items) => [merge(items.map(({ id }) => id))];
  f.state.duringRun = () => new Promise((resolve) => { release = resolve; });
  await f.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  f.cleanup.dispose();
  f.memory.close();
  release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.write((db) => db.prepare("SELECT count(*) AS n FROM memory_change_requests").get()?.n), 0);
  assert.equal((await f.request({ action: "start", generation: "x", scope: { kind: "host" }, helper: null })).state, "error");
  assert.ok(!readFileSync(f.configPath, "utf8").includes("jobId"));
});

function helperFixture(t: TestContext, options: { cleanupTimeoutMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-task-"));
  const log = { archives: 0, deleted: [] as string[], helpers: [] as { labels: Record<string, string>; config: Record<string, unknown> }[], prompts: [] as string[], saved: [] as string[] };
  const state = {
    settings: { ...defaultRecapSettings, customModel: true, provider: "claude", model: "haiku" },
    archive: async (): Promise<object> => ({ archivedAt: "2026-06-01T00:00:00Z", error: null }),
    deleteHelper: async () => {},
    run: async (_prompt: string): Promise<object> => ({ status: "idle", lastMessage: '{"title":"제목","summary":"요약"}' }),
  };
  t.mock.method(console, "warn", () => {});
  const summarizer = createRecapSummarizer({
    readSettings: () => state.settings, extractFiles: () => [], redact: redactRecapText, isSafe: safeRecapText, helperDirectory: join(dir, "helper"),
    deleteHelper: async (id) => { await state.deleteHelper(); log.deleted.push(id); }, ...options,
  });
  t.after(async () => { await summarizer.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const archivedAt = "2026-06-01T00:00:00.000Z";
  const message = (type: string, seq: number) => ({ item: { type, text: "작업을 정리함" }, seqStart: seq, seqEnd: seq });
  const paseo = {
    agents: { ref: (id: string) => ({
      id, cwd: dir, workspaceId: "ws", address: { serverId: "host-a" },
      refresh: async () => ({ agent: { id, provider: "claude", model: "haiku", labels: {}, title: "작업", archivedAt }, project: { projectKey: "p", workspaceName: "w" } }),
      timeline: { refetch: async () => ({ entries: [message("user_message", 1), message("assistant_message", 2)], startCursor: { epoch: "e", seq: 1 }, endCursor: { epoch: "e", seq: 2 }, hasOlder: false, hasNewer: false }) },
    }) },
    workspaces: { create: async () => ({
      id: "ws-helper", archive: async () => { log.archives++; return state.archive(); },
      agents: { create: async (input: (typeof log.helpers)[number]) => {
        log.helpers.push(input);
        return { id: `helper-${log.helpers.length}`, run: async (prompt: string) => { log.prompts.push(prompt); return state.run(prompt); } };
      } },
    }) },
    providers: {
      snapshot: async () => ({ entries: [{ provider: "claude", enabled: true, status: "ready", modes: [{ id: "plan" }] }] }),
      listModels: async () => ({ models: [{ id: "haiku", label: "Haiku", thinkingOptions: [{ id: "low", label: "Low" }] }] }),
    },
  };
  const task = (changes: Partial<HelperTask<string>> = {}, signal = new AbortController().signal) => summarizer.runTask({
    projectId: "p", provider: "claude", model: "haiku", systemPrompt: "system", prompt: "task prompt", title: "Memory cleanup helper",
    beforeSend: () => {}, parse: (output) => output, ...changes,
  }, paseo as never, signal);
  const archiveRecap = (agentId: string) => summarizer.enqueueArchived({
    agentId, archivedAt, paseo: paseo as never, check: () => {}, save: (source) => { log.saved.push(source.agent.id); }, skipped: (reason) => { log.saved.push(reason); },
  });
  async function until(check: () => boolean) {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(check(), JSON.stringify(log));
  }
  return { summarizer, state, log, task, archiveRecap, until };
}

test("a helper task runs on the chosen model with the same restrictions while recaps are off", async (t) => {
  const f = helperFixture(t);
  const { value, cleanupError } = await f.task();
  assert.equal(value, '{"title":"제목","summary":"요약"}');
  assert.equal(cleanupError, null);
  const [helper] = f.log.helpers;
  assert.deepEqual([helper?.labels["smem-auto"], helper?.labels[RECAP_HELPER_LABEL]], ["off", RECAP_HELPER_PURPOSE]);
  assert.deepEqual([helper?.config.provider, helper?.config.modeId, helper?.config.thinkingOptionId, helper?.config.systemPrompt], ["claude/haiku", "plan", "low", "system"]);
  assert.equal((helper?.config.toolPolicy as { unmatched: string }).unmatched, "deny");
  await assert.rejects(f.task({ beforeSend: () => { throw new Error("settings changed"); } }), /settings changed/);
  await assert.rejects(f.task({ model: "gone" }), /not in the list of selectable models/);
  assert.equal(f.log.prompts.length, 1);
  assert.deepEqual(f.log.deleted, ["helper-1", "helper-2"]);
});

test("helper tasks share the two job slots, and a failed one does not stop the automatic recap queue", async (t) => {
  const f = helperFixture(t);
  f.state.settings.enabled = true;
  const failures: ((error: Error) => void)[] = [];
  f.state.run = (prompt) => prompt === "task prompt" ? new Promise((_resolve, reject) => { failures.push(reject); }) : Promise.resolve({ status: "idle", lastMessage: '{"title":"제목","summary":"요약"}' });
  const results = [f.task(), f.task()].map((work) => work.then(() => "done", (error: Error) => error.message));
  await f.until(() => failures.length === 2);
  await assert.rejects(f.task(), /still running/);
  f.archiveRecap("archived-1");
  f.archiveRecap("archived-2");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(f.log.saved, []);
  failures[0]!(new Error("model failed"));
  await f.until(() => f.log.saved.length === 2);
  assert.deepEqual(f.log.saved, ["archived-1", "archived-2"]);
  // Either task may have reached the model first.
  assert.equal(await Promise.race(results), "model failed");
  await f.summarizer.dispose();
  const others = (await Promise.all(results)).filter((message) => message !== "model failed");
  assert.equal(others.length, 1);
  assert.match(others[0]!, /abort/i);
  await assert.rejects(f.task(), /shutting down/);
});

test("archiving the helper workspace is retried once, and only after its helper was deleted", async (t) => {
  const f = helperFixture(t);
  const failOnce = () => {
    let calls = 0;
    f.log.archives = 0;
    f.state.archive = async () => {
      if (++calls === 1) throw new Error("agent still attached");
      return { archivedAt: "2026-06-01T00:00:00Z", error: null };
    };
  };
  failOnce();
  assert.equal((await f.task()).cleanupError, null);
  assert.equal(f.log.archives, 2);
  failOnce();
  f.state.deleteHelper = async () => { throw new Error("cli failed"); };
  assert.match((await f.task()).cleanupError!, /still attached.*cli failed/);
  assert.equal(f.log.archives, 1);
  f.state.deleteHelper = async () => {};
  f.log.archives = 0;
  f.state.archive = async () => ({ archivedAt: null, error: "refused" });
  assert.match((await f.task()).cleanupError!, /refused/);
  assert.equal(f.log.archives, 2);
});

test("a workspace whose archive timed out is archived with a new time limit once its helper is gone, but not after shutdown", async (t) => {
  const f = helperFixture(t, { cleanupTimeoutMs: 40 });
  f.state.archive = async () => f.log.archives === 1 ? new Promise(() => {}) : { archivedAt: "2026-06-01T00:00:00Z", error: null };
  assert.equal((await f.task()).cleanupError, null);
  assert.equal(f.log.archives, 2);

  // Longer than the time a shutdown waits, so the first attempt ends after it.
  const closing = helperFixture(t, { cleanupTimeoutMs: 1_700 });
  closing.state.archive = () => new Promise(() => {});
  const work = closing.task();
  await closing.until(() => closing.log.archives === 1);
  await closing.summarizer.dispose();
  assert.match((await work).cleanupError!, /Could not archive/);
  assert.deepEqual([closing.log.archives, closing.log.deleted], [1, ["helper-1"]]);
});

test("no second archive attempt starts while the plugin waits to shut down", async (t) => {
  const f = helperFixture(t);
  let fail: (error: Error) => void = () => {};
  f.state.archive = () => new Promise((_resolve, reject) => { fail = reject; });
  const work = f.task();
  await f.until(() => f.log.archives === 1);
  const stopped = f.summarizer.dispose();
  fail(new Error("agent still attached"));
  assert.match((await work).cleanupError!, /still attached/);
  await stopped;
  assert.deepEqual([f.log.archives, f.log.deleted], [1, ["helper-1"]]);
});
