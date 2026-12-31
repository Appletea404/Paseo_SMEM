import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { contributeMemory } from "../index.server.ts";
import { normalized } from "./auto-memory.ts";
import { MemoryService } from "./memory.ts";
import { RecapStore } from "./recaps.ts";

const day = 86_400_000;
const host = { kind: "host", id: "host-a" };
const start = Date.UTC(2026, 5, 1, 9);

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-usage-"));
  const path = join(dir, "memory.sqlite");
  const service = new MemoryService();
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  function query(sql: string, file = path) {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
  }
  const save = (text: string, scope = host) => service.saveAuto("host-a", scope, "preference", text, normalized(text), "{}");
  const usage = (turnId?: string, now = start, agentId = "agent") => ({ hostId: "host-a", agentId, turnId, now });
  const hits = () => query("SELECT collection, item_key, hit_count, last_used_at_ms FROM memory_usage WHERE hit_count > 0 ORDER BY collection, item_key");
  return { dir, path, service, query, save, usage, hits };
}

// Any program without this plugin's SQL functions, such as the sqlite3 shell.
function external(path: string, run: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(path);
  try { run(db); } finally { db.close(); }
}

test("an existing database gains usage tables without changing any stored row, column or index", (t) => {
  const { service, path, query, save } = setup(t);
  service.configure(path, undefined, start);
  const { generation } = service.search("approved", "");
  service.createApproved(generation, host, "Approved entry", true);
  save("Automatic entry");
  const store = new RecapStore(() => service.database());
  store.save({ generation, hostId: "host-a", scope: { kind: "project", id: "p" }, agentId: "a", title: "제목", summary: "요약", files: [], origin: "manual", retentionDays: 60, now: start });
  service.close();
  // Return the file to what the previous version left behind.
  external(path, (db) => db.exec(`DROP TRIGGER memory_usage_approved_ad; DROP TRIGGER memory_usage_auto_ad; DROP TRIGGER memory_usage_auto_au; DROP TRIGGER memory_usage_recap_ad;
    DROP TABLE memory_change_targets; DROP TABLE memory_change_requests; DROP TABLE memory_usage; DROP TABLE memory_usage_days`));
  const snapshot = () => ["memories", "auto_memories", "session_recaps"].map((table) =>
    [query(`SELECT rowid, * FROM ${table}`), query(`SELECT name FROM pragma_table_info('${table}')`)]);
  const before = snapshot();
  service.configure(path, undefined, start + day);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(query("SELECT collection, hit_count, last_used_at_ms, first_seen_at_ms FROM memory_usage ORDER BY collection"),
    ["approved", "auto", "recap"].map((collection) => ({ collection, hit_count: 0, last_used_at_ms: null, first_seen_at_ms: start + day })));
  service.configure(path, undefined, start + 5 * day);
  assert.deepEqual(new Set(query("SELECT first_seen_at_ms FROM memory_usage").map((row) => row.first_seen_at_ms)), new Set([start + day]));
  external(path, (db) => { for (const fts of ["memories_fts", "auto_memories_fts", "session_recaps_fts"]) db.prepare(`INSERT INTO ${fts}(${fts}, rank) VALUES ('integrity-check', 1)`).run(); });
});

test("usage follows an edited memory and is deleted with it, even by a program without the plugin's functions", (t) => {
  const { service, path, query, save, usage, hits } = setup(t);
  service.configure(path, undefined, start);
  save('Report "quoted" \\ names');
  save("Report other names");
  service.lookupAuto("host-a", host, "", undefined, usage("t"));
  service.configure(path, undefined, start);
  assert.equal(hits().length, 2);
  external(path, (db) => {
    db.exec("UPDATE auto_memories SET text = 'Changed', normalized = 'changed' WHERE normalized LIKE '%quoted%'");
    db.exec("DELETE FROM auto_memories WHERE normalized LIKE '%other%'");
  });
  assert.deepEqual(hits().map((row) => row.item_key), [JSON.stringify(["host-a", "host", "host-a", "changed"])]);
  external(path, (db) => db.exec("DELETE FROM auto_memories"));
  assert.deepEqual(query("SELECT * FROM memory_usage"), []);
});

test("hits are counted once per turn, written after two seconds, and never for a deleted row", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, path, query, usage, hits } = setup(t);
  service.configure(path, undefined, start);
  const { generation } = service.search("approved", "");
  const { id } = service.createApproved(generation, host, "Kept entry", false) as { id: string };
  service.createApproved(generation, host, "Removed entry", false);
  const lookup = (context: ReturnType<typeof usage>, options = {}) => service.lookup([host], { ...options, usage: context });
  lookup(usage("turn-1"));
  lookup(usage("turn-1"));
  lookup(usage("turn-2", start + 1000), { limit: 1, query: "kept" });
  lookup(usage(undefined, start + 2000));
  lookup(usage(undefined, start + 3000));
  assert.deepEqual(hits(), []);
  const removed = service.search("approved", "Removed").memories[0]!;
  assert.ok(removed.kind === "approved");
  service.deleteApproved({ generation, id: removed.id, expectedText: removed.text, expectedSourceHash: removed.sourceHash });
  t.mock.timers.tick(1_999);
  assert.deepEqual(hits(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(hits(), [{ collection: "approved", item_key: id, hit_count: 3, last_used_at_ms: start + 2000 }]);
  assert.equal(query("SELECT * FROM memory_usage WHERE collection = 'approved'").length, 1);
  lookup(usage("turn-3", start + day));
  t.mock.timers.tick(2_000);
  assert.deepEqual(query("SELECT * FROM memory_usage_days ORDER BY day"),
    [start, start + day].map((at) => ({ collection: "approved", host_id: "host-a", day: Math.floor(at / day) })));
});

test("a locked database neither delays nor fails a lookup, and the counts are written on the next try", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, path, save, usage, hits } = setup(t);
  service.configure(path, undefined, start);
  save("Report test names");
  external(path, (other) => {
    other.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    assert.equal(service.lookupAuto("host-a", host, "report", undefined, usage("t1")).length, 1);
    t.mock.timers.tick(2_000);
    assert.equal(service.lookupAuto("host-a", host, "report", undefined, usage("t2")).length, 1);
    // A write that waited would take the whole busy timeout of three seconds.
    assert.ok(performance.now() - started < 1_500);
    other.exec("ROLLBACK");
  });
  assert.equal(service.database()!.db.prepare("PRAGMA busy_timeout").get()?.timeout, 3000);
  t.mock.timers.tick(29_999);
  assert.deepEqual(hits(), []);
  t.mock.timers.tick(1);
  assert.equal(hits()[0]?.hit_count, 2);
});

test("a failed usage write is dropped with one warning and later lookups still work", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  const { service, path, save, usage } = setup(t);
  service.configure(path, undefined, start);
  save("Report test names");
  external(path, (db) => db.exec("DROP TABLE memory_usage_days"));
  for (const turn of ["t1", "t2"]) {
    assert.equal(service.lookupAuto("host-a", host, "report", undefined, usage(turn)).length, 1);
    t.mock.timers.tick(2_000);
  }
  assert.equal(warnings.length, 1);
});

test("pending counts are written to the database they came from when it is replaced or closed", (t) => {
  const { service, dir, path, save, usage, hits, query } = setup(t);
  service.configure(path, undefined, start);
  save("Report test names");
  service.lookupAuto("host-a", host, "report", undefined, usage("t1"));
  const other = join(dir, "other.sqlite");
  service.configure(other, undefined, start);
  assert.equal(hits()[0]?.hit_count, 1);
  assert.deepEqual(query("SELECT * FROM memory_usage", other), []);
  save("Report test names");
  service.lookupAuto("host-a", host, "report", undefined, usage("t1"));
  service.close();
  assert.equal(query("SELECT hit_count FROM memory_usage", other)[0]?.hit_count, 1);
});

test("counts that are not written yet follow an edit and disappear with a deletion", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, path, save, usage, hits } = setup(t);
  service.configure(path, undefined, start);
  const { generation } = service.search("auto", "");
  const target = (text: string) => {
    const item = service.search("auto", text).memories[0]!;
    assert.ok(item.kind === "auto");
    return { generation, rowid: item.rowid, hostId: item.hostId, scope: item.scope, expectedText: item.text, expectedSourceHash: item.sourceHash };
  };
  const lookup = (turn: string) => assert.equal(service.lookupAuto("host-a", host, "report", undefined, usage(turn)).length, 1);

  // The same wording learned again must not inherit the deleted memory's use.
  save("Report test names");
  lookup("t1");
  assert.equal(service.deleteAuto(target("Report test names")).status, "deleted");
  save("Report test names");
  t.mock.timers.tick(2_000);
  assert.deepEqual(hits(), []);
  lookup("t1");
  t.mock.timers.tick(2_000);
  assert.equal(hits()[0]?.hit_count, 1);

  // Changing only the capitals keeps the key but not the source. The use that was waiting stays, and the same turn still counts once.
  lookup("t2a");
  assert.equal(service.editAuto(target("Report test names"), "REPORT test names").status, "updated");
  t.mock.timers.tick(2_000);
  assert.equal(hits()[0]?.hit_count, 2);
  lookup("t2a");
  t.mock.timers.tick(2_000);
  assert.equal(hits()[0]?.hit_count, 2);

  // So does an edit that changes the key.
  lookup("t2");
  assert.equal(service.editAuto(target("REPORT test names"), "Report exact test names").status, "updated");
  lookup("t2");
  t.mock.timers.tick(2_000);
  assert.deepEqual(hits().map(({ item_key, hit_count }) => [item_key, hit_count]), [[JSON.stringify(["host-a", "host", "host-a", "report exact test names"]), 3]]);

  // A change that is rolled back leaves the waiting counts alone.
  save("Unique note");
  lookup("t3");
  assert.equal(service.editAuto(target("Report exact test names"), "Unique note").status, "duplicate");
  t.mock.timers.tick(2_000);
  assert.equal(hits()[0]?.hit_count, 4);
});

test("a memory that another connection deleted and stored again does not inherit the uses that were waiting", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, path, save, usage, hits } = setup(t);
  service.configure(path, undefined, start);
  save("Report test names");
  const lookup = () => assert.equal(service.lookupAuto("host-a", host, "report", undefined, usage("t")).length, 1);
  lookup();
  external(path, (db) => {
    db.exec("DELETE FROM auto_memories");
    db.prepare("INSERT INTO auto_memories VALUES ('host-a', 'host', 'host-a', 'preference', 'Report test names', 'report test names', ?)").run('{"id":"new"}');
  });
  t.mock.timers.tick(2_000);
  assert.deepEqual(hits(), []);
  // The new memory is counted on its own, even in the same turn.
  lookup();
  lookup();
  t.mock.timers.tick(2_000);
  assert.equal(hits()[0]?.hit_count, 1);
});

test("editing a memory that another connection stored again does not carry over the uses of the deleted one", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, path, save, usage, hits } = setup(t);
  service.configure(path, undefined, start);
  const { generation } = service.search("auto", "");
  save("Report test names");
  const lookup = () => assert.equal(service.lookupAuto("host-a", host, "report", undefined, usage("t")).length, 1);
  lookup();
  external(path, (db) => {
    db.exec("DELETE FROM auto_memories");
    db.prepare("INSERT INTO auto_memories VALUES ('host-a', 'host', 'host-a', 'preference', 'Report test names', 'report test names', ?)").run('{"id":"new"}');
  });
  const item = service.search("auto", "").memories[0]!;
  assert.ok(item.kind === "auto");
  const target = { generation, rowid: item.rowid, hostId: item.hostId, scope: item.scope, expectedText: item.text, expectedSourceHash: item.sourceHash };
  assert.equal(service.editAuto(target, "Report exact test names").status, "updated");
  t.mock.timers.tick(2_000);
  assert.deepEqual(hits(), []);
  lookup();
  t.mock.timers.tick(2_000);
  assert.equal(hits()[0]?.hit_count, 1);
});

test("only agent lookups count: startup delivery, settings lists and result shapes stay as they were", async (t) => {
  const { dir, path, hits } = setup(t);
  const hooks: Record<string, (...args: any[]) => any> = {};
  const handlers: Record<string, (...args: any[]) => any> = {};
  const server = {
    addHook: (name: string, fn: (...args: any[]) => any) => { hooks[name] = fn; },
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  const cleanup = contributeMemory(server, join(dir, "settings.json"), () => start);
  let closed = false;
  t.after(() => { if (!closed) return cleanup(); });
  handlers["memory.database"]!({ path });
  handlers["memory.auto-settings"]!({ use: true });
  handlers["memory.recap-settings"]!({ enabled: true, startupIndex: true });
  const agent = { id: "agent", provider: "claude", workspaceId: "w", parentAgentId: null, cwd: dir, labels: {}, activeTurn: { turnId: "turn" }, background: false, internal: false };
  const entry = { item: { type: "user_message", text: "확인", clientMessageId: "c" }, turnId: "turn", seqStart: 1, seqEnd: 1, provider: "claude" };
  const handle = {
    id: "agent", cwd: dir, workspaceId: "w", address: { serverId: "host-a" }, current: () => agent, refresh: async () => ({ agent }),
    timeline: { refetch: async () => ({ agentId: "agent", projection: "canonical", epoch: "e", entries: [entry], agent }) },
  };
  const paseo = {
    agents: { ref: () => handle }, hosts: { list: async () => ({ self: { serverId: "host-a" } }) },
    workspaces: { ref: () => ({ refresh: async () => ({ projectId: "p", name: "w" }) }) },
  };
  const environment = { paseo, agent, signal: new AbortController().signal };
  const { generation } = handlers["memory.status"]!({});
  await handlers["memory.create"]!({ generation, scope: { kind: "host" }, text: "Approved names", pin: true }, { paseo });
  external(path, (db) => {
    db.prepare("INSERT INTO auto_memories VALUES ('host-a', 'host', 'host-a', 'preference', 'Automatic names', 'automatic names', ?)").run(JSON.stringify({ format: "paseo-smem-auto" }));
    db.prepare("INSERT INTO session_recaps VALUES ('r1', 'host-a', 'project', 'p', 'agent', NULL, 'Recap names', 'summary', '[]', 'manual', ?)").run(start);
  });
  const opened = await hooks["agent.open.before"]!({ request: { ...agent, agentId: "agent", reason: "create", purpose: "interactive", tools: [] } }, environment);
  for (const delivered of [/Approved names/, /Automatic names/, /Recap names/]) assert.match(opened.appendSystemPrompt.join("\n"), delivered);
  for (const kind of ["approved", "auto"]) handlers["memory.search"]!({ kind, query: "names" });
  await handlers["memory.recap.search"]!({ query: "names" }, { paseo });
  const call = async (name: string, input: object) => {
    const tool: AgentToolDefinition = opened.tools.find((item: { name: string }) => item.name === name);
    return (await tool.execute(tool.input.parse(input), environment as unknown as Parameters<AgentToolDefinition["execute"]>[1])).structuredContent as Record<string, any>;
  };
  // Reconnecting writes anything that was counted so far.
  handlers["memory.database"]!({ path });
  assert.deepEqual(hits(), []);
  const approved = await call("memory_lookup", { scopes: ["host"], query: "names" });
  assert.deepEqual(Object.keys(approved.memories[0]).sort(), ["id", "scope", "text", "verification"]);
  assert.deepEqual((await call("memory_auto_lookup", { query: "names" })).memories, [{ text: "Automatic names", kind: "preference", scope: "host" }]);
  assert.deepEqual((await call("memory_recap_lookup", { query: "names" })).recaps,
    [{ title: "Recap names", summary: "summary", files: [], scope: "project", origin: "manual", createdAt: new Date(start).toISOString() }]);
  await cleanup();
  closed = true;
  assert.deepEqual(hits().map((row) => [row.collection, row.hit_count]), [["approved", 1], ["auto", 1], ["recap", 1]]);
});

test("a search puts phrase matches first, then frequent use, while the two newest matches always stay", (t) => {
  const { service, path, save, usage } = setup(t);
  service.configure(path, undefined, start);
  for (let i = 1; i <= 8; i++) save(`Include item ${i} in failure reports`);
  save("Write failure notes before reports");
  const texts = (now = start) => service.lookupAuto("host-a", host, "failure reports", undefined, { ...usage("ranked", now), agentId: "reader" }).map((row) => String(row.text).replace(/\D/g, ""));
  assert.deepEqual(texts(), ["8", "7", "6", "5", "4"]);
  for (const [item, times] of [[1, 12], [2, 4], [3, 4]]) {
    for (let i = 0; i < times!; i++) assert.equal(service.lookupAuto("host-a", host, `item ${item}`, undefined, usage(`${item}-${i}`)).length, 1);
  }
  service.configure(path, undefined, start);
  // The first call above also counted items 4 to 8 once.
  assert.deepEqual(texts(), ["8", "7", "1", "3", "2"]);
  // Old use no longer counts.
  assert.deepEqual(texts(start + 91 * day), ["8", "7", "6", "5", "4"]);
  assert.deepEqual(service.lookupAuto("host-a", host, "").map((row) => String(row.text).replace(/\D/g, "")), ["", "8", "7", "6", "5"]);
  assert.equal(service.search("auto", "failure").memories[0]?.text, "Write failure notes before reports");

  const { generation } = service.search("approved", "");
  for (const text of ["Test names in reports", "Use contested names", "Names of each test"]) service.createApproved(generation, host, text, false);
  assert.deepEqual(service.lookup([host], { query: "test names" }).memories.map(({ text }) => text), ["Test names in reports", "Names of each test", "Use contested names"]);
  assert.deepEqual(service.lookup([host]).memories.map(({ text }) => text), ["Names of each test", "Use contested names", "Test names in reports"]);
});

test("a recap search prefers an exact title, then a file name, then a phrase in the text", (t) => {
  const { service, path } = setup(t);
  service.configure(path, undefined, start);
  const { generation } = service.database()!;
  const store = new RecapStore(() => service.database());
  const scope = { kind: "project" as const, id: "p" };
  for (const [index, [title, summary, files]] of ([
    ["auth", "exact title", []], ["Other", "changed one file", ["server/auth.ts"]], ["Later", "worked on auth again", []], ["Newest", "folder only", ["auth/readme.md"]],
  ] as [string, string, string[]][]).entries()) {
    store.save({ generation, hostId: "host-a", scope, agentId: "a", title, summary, files, origin: "manual", retentionDays: 60, now: start + index });
  }
  const found = (query: string) => store.lookup(generation, "host-a", scope, query, 5, 60, start + 10).map(({ title }) => title);
  assert.deepEqual(found("AUTH"), ["auth", "Other", "Later", "Newest"]);
  assert.deepEqual(found(""), ["Newest", "Later", "Other", "auth"]);
});
