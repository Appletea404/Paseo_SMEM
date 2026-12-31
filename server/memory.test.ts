import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MemoryService } from "./memory.ts";
import { normalized } from "./auto-memory.ts";
import { findSource, sameContext, scopeId, sources } from "./context.ts";
import { lookupInput, memoryCreate, proposeInput } from "../shared/contracts.ts";
import { z } from "zod";
import { contributeMemory } from "../index.server.ts";
import type { PluginServerContext } from "@getpaseo/plugin/server";

const context = { agentId: "agent", serverId: "host-a", workspaceId: "workspace-a", projectId: "project-a", cwd: null, workspaceName: null };
const source = { role: "user_message" as const, excerpt: "example", locator: { agentId: "agent", serverId: "host-a", projection: "projected" as const, epoch: "epoch", seqStart: 1, seqEnd: 1, hash: "hash" } };

test("proposal tool schema exposes object and array inputs and validates actions", () => {
  const schema = z.toJSONSchema(proposeInput);
  assert.equal(schema.type, "object");
  const locator = schema.properties?.locator;
  const candidatesSchema = schema.properties?.candidates;
  assert.ok(locator && typeof locator === "object");
  assert.ok(candidatesSchema && typeof candidatesSchema === "object");
  assert.equal(locator.type, "object");
  assert.equal(candidatesSchema.type, "array");
  assert.equal(proposeInput.safeParse({ action: "sources" }).success, true);
  assert.equal(proposeInput.safeParse({ action: "propose" }).success, false);
  const candidates = [{ id: "a", text: "one", scopeKind: "host" }, { id: "b", text: "two", scopeKind: "project" }];
  assert.equal(proposeInput.safeParse({ action: "propose", locator: source.locator, candidates }).success, true);
  const defaults = proposeInput.parse({ action: "propose", locator: source.locator, candidates: [{ id: "a", text: "one" }, candidates[1]] });
  assert.deepEqual(defaults.candidates?.map(item => item.scopeKind), ["host", "project"]);
  assert.equal(proposeInput.safeParse({ action: "propose", locator: JSON.stringify(source.locator), candidates }).success, false);
  assert.equal(proposeInput.safeParse({ action: "propose", locator: source.locator, candidates: JSON.stringify(candidates) }).success, false);
  assert.equal(proposeInput.safeParse({ action: "propose", locator: source.locator, candidates: candidates.slice(0, 1) }).success, false);
});

test("selection, cancellation, scope filtering and confirmation identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const service = new MemoryService();
  const project = { kind: "project" as const, id: "project-a" };
  const host = { kind: "host" as const, id: "host-a" };
  const candidates = [{ id: "a", text: "first", scope: project }, { id: "b", text: "second", scope: host }];
  try {
    const p = service.propose(context, source, candidates);
    assert.throws(() => service.lookup([project]), /not been configured/);
    service.configure(join(dir, "memory.sqlite"));
    assert.deepEqual(service.lookup([project]).memories, []);
    const edited = [{ ...candidates[0]!, text: "user edited" }];
    assert.equal(service.confirm("agent", p.id, 1, "confirmation-1", edited, context), 1);
    assert.equal(service.cancel("agent", p.id, 1), false);
    assert.equal(service.confirm("agent", p.id, 1, "confirmation-1", edited, context), 1);
    assert.throws(() => service.confirm("agent", p.id, 1, "confirmation-1", candidates, context), /different content/);
    assert.equal(service.lookup([project]).memories[0]?.text, "user edited");
    assert.deepEqual(service.lookup([host]).memories, []);
    assert.deepEqual(service.lookup([{ kind: "project", id: "project-b" }]).memories, []);
    const canceled = service.propose(context, source, candidates);
    assert.equal(service.cancel("agent", canceled.id, 1), true);
    assert.equal(service.cancel("agent", canceled.id, 1), false);
    assert.throws(() => service.confirm("agent", canceled.id, 1, "confirmation-2", candidates, context), /unavailable/);
    assert.equal(service.lookup([project]).memories.length, 1);
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a closed service no longer hands out its database", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const service = new MemoryService();
  try {
    service.configure(join(dir, "memory.sqlite"));
    assert.ok(service.database());
    service.close();
    assert.equal(service.database(), undefined);
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("failed initialization leaves the existing database available", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const service = new MemoryService();
  const scope = { kind: "host" as const, id: "host-a" };
  try {
    service.configure(join(dir, "valid.sqlite"));
    const candidate = { id: "a", text: "kept", scope };
    const p = service.propose(context, source, [candidate]);
    service.confirm("agent", p.id, 1, "confirmed", [candidate], context);
    const broken = join(dir, "broken.sqlite");
    const db = new DatabaseSync(broken);
    db.exec("CREATE TABLE other (id INTEGER); CREATE INDEX confirmations ON other(id)");
    db.close();
    assert.throws(() => service.configure(broken));
    assert.equal(service.lookup([scope]).memories[0]?.text, "kept");
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a database failure rolls back the complete confirmation", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const path = join(dir, "memory.sqlite");
  const service = new MemoryService();
  const scope = { kind: "host" as const, id: "host-a" };
  try {
    service.configure(path);
    const db = new DatabaseSync(path);
    db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON memories WHEN NEW.text = 'reject' BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    db.close();
    const candidates = [{ id: "a", text: "first", scope }, { id: "b", text: "reject", scope }];
    const p = service.propose(context, source, candidates);
    assert.throws(() => service.confirm("agent", p.id, 1, "atomic", candidates, context));
    assert.deepEqual(service.lookup([scope]).memories, []);
    assert.equal(service.confirm("agent", p.id, 1, "atomic", [candidates[0]!], context), 1);
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("invalid selection does not partially save", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const service = new MemoryService();
  const scope = { kind: "host" as const, id: "host-a" };
  try {
    service.configure(join(dir, "memory.sqlite"));
    const candidate = { id: "a", text: "one", scope };
    const p = service.propose(context, source, [candidate]);
    assert.throws(() => service.confirm("agent", p.id, 1, "bad", [candidate, { ...candidate, id: "missing" }], context));
    assert.deepEqual(service.lookup([scope]).memories, []);
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("timeline locators are tied to the returned projection, epoch and text", async () => {
  const entries = [
    { item: { type: "user_message", text: "original", messageId: "message" }, seqStart: 1, seqEnd: 1 },
    { item: { type: "assistant_message", text: "assistant" }, seqStart: 2, seqEnd: 2 },
    { item: { type: "user_message", text: "<paseo-system>forwarded</paseo-system>" }, seqStart: 3, seqEnd: 3 },
  ];
  const page = { projection: "projected", epoch: "epoch", entries, error: null, staleCursor: false, reset: false, gap: false };
  const handle = { id: "agent", address: { serverId: "host-a" }, timeline: { refetch: async (options: { direction: string }) => options.direction === "tail" ? page : { ...page, entries: [entries[0]] } } } as unknown as Parameters<typeof sources>[0];
  const found = await sources(handle);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.locator.projection, "projected");
  assert.equal((await findSource(handle, found[0]!.locator)).excerpt, "original");
  for (const locator of [{ ...found[0]!.locator, hash: "wrong" }, { ...found[0]!.locator, epoch: "old" }, { ...found[0]!.locator, agentId: "other" }, { ...found[0]!.locator, seqStart: 2 }]) {
    await assert.rejects(findSource(handle, locator), /mismatch|match|verified/);
  }
  entries[0]!.item.text = "changed";
  await assert.rejects(findSource(handle, found[0]!.locator), /match/);
  page.staleCursor = true;
  await assert.rejects(findSource(handle, found[0]!.locator), /verified/);
});

test("scope and context changes cannot redirect a proposal", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const service = new MemoryService();
  const candidate = { id: "a", text: "original", scope: { kind: "project" as const, id: "project-a" } };
  try {
    service.configure(join(dir, "memory.sqlite"));
    assert.throws(() => scopeId({ ...context, projectId: null }, "project"), /unavailable/);
    assert.equal(sameContext(context, { ...context, workspaceId: "other" }), false);
    assert.throws(() => service.propose(context, source, [{ ...candidate, scope: { ...candidate.scope, id: "other" } }]), /scope/);
    const p = service.propose(context, source, [candidate]);
    assert.throws(() => service.confirm("agent", p.id, 1, "id", [candidate], { ...context, projectId: "other" }), /context/);
    assert.throws(() => service.confirm("agent", p.id, 1, "id", [{ ...candidate, scope: { ...candidate.scope, id: "other" } }], context), /scope/);
    assert.deepEqual(service.lookup([candidate.scope]).memories, []);
    const edited = { ...candidate, text: "  edited exactly  ", scope: { kind: "host" as const, id: "host-a" } };
    service.confirm("agent", p.id, 1, "id", [edited], context);
    const stored = service.lookup([edited.scope]).memories[0]!;
    assert.equal(stored.text, edited.text);
    assert.equal(JSON.parse(stored.source).version, 1);
    assert.equal(stored.source.includes("example"), false);
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("legacy source and confirmation payload remain unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const path = join(dir, "memory.sqlite");
  const service = new MemoryService();
  const selected = [{ id: "a", text: "old", scope: { kind: "host" as const, id: "host-a" } }];
  try {
    service.configure(path);
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("legacy-id", JSON.stringify({ agentId: "agent", id: "old-proposal", revision: 1, selected }));
    db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run("old-memory", "old", "host", "host-a", "legacy source", "legacy-id");
    db.close();
    assert.equal(service.confirmed("agent", "old-proposal", 1, "legacy-id", selected), true);
    assert.equal(service.lookup([selected[0]!.scope]).memories[0]!.source, "legacy source");
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("native permission hooks connect confirmed selections to one transaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const path = join(dir, "memory.sqlite");
  const handlers: Record<string, (...args: any[]) => any> = {};
  const hooks: Record<string, (...args: any[]) => any> = {};
  const server = {
    addHook: (name: string, fn: (...args: any[]) => any) => { hooks[name] = fn; },
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  const cleanup = contributeMemory(server, join(dir, "settings.json"));
  const agent = { id: "agent", provider: "codex" };
  let appendCalls = 0;
  let currentProject = "project-a";
  let parentAgentId: string | undefined;
  let onSource = () => {};
  const handle = {
    id: "agent", address: { serverId: "host-a" }, workspaceId: "workspace-a", cwd: "E:\\project",
    refresh: async () => ({ agent: { parentAgentId } }),
    timeline: {
      refetch: async () => { onSource(); return { projection: "projected", epoch: "epoch", error: null, staleCursor: false, reset: false, gap: false, entries: [{ item: { type: "user_message", text: "source text", messageId: "message" }, seqStart: 1, seqEnd: 1 }] }; },
      append: async () => { appendCalls++; },
    },
  };
  const paseo = { agents: { ref: () => handle }, workspaces: { ref: () => ({ refresh: async () => ({ projectId: currentProject, name: "workspace" }) }) } };
  const signal = new AbortController();
  const hookContext = { paseo, signal: signal.signal };
  try {
    const tools = (await hooks["agent.open.before"]!({ request: { tools: [] } }, hookContext)).tools;
    const tool = tools.find((item: { name: string }) => item.name === "memory_propose");
    const toolContext = { agent, paseo };
    const listed = (await tool.execute({ action: "sources" }, toolContext)).structuredContent;
    assert.equal(appendCalls, 0);
    assert.equal(handlers["memory.confirm"], undefined);
    assert.equal(handlers["memory.cancel"], undefined);
    handlers["memory.database"]!({ path });
    const candidates = [{ id: "a", text: "one", scopeKind: "project" }, { id: "b", text: "two", scopeKind: "host" }];
    const start = async () => (await tool.execute({ action: "propose", locator: listed.sources[0].locator, candidates }, toolContext)).structuredContent;
    const status = async (proposalId: string) => (await tool.execute({ action: "status", proposalId, revision: 1 }, toolContext)).structuredContent;
    const requestFor = (view: any, id: string) => { const q = view.next.arguments.questions[0]; return { id, provider: "codex", name: "request_user_input_async", kind: "question", input: { questions: [{ id: "0", header: "Question 1", question: q.title, options: q.options.map((label: string) => ({ label })), isOther: true }] } }; };
    const answer = { behavior: "allow", updatedInput: { answers: { "Question 1": "표시 항목 모두 저장" } } };
    const first = await start();
    assert.equal(first.status, "awaiting_question");
    assert.equal((await status(first.proposalId)).status, "awaiting_question");
    const request = requestFor(first, "request-1");
    await hooks["agent.permission.before"]!({ agent: { ...agent, id: "other" }, request }, hookContext);
    await hooks["agent.permission.after"]!({ agent, requestId: "wrong", resolution: answer }, hookContext);
    assert.equal((await status(first.proposalId)).status, "awaiting_question");
    await hooks["agent.permission.before"]!({ agent, request }, hookContext);
    await hooks["agent.permission.after"]!({ agent, requestId: request.id, resolution: answer }, hookContext);
    const saved = await status(first.proposalId);
    assert.equal(saved.status, "committed");
    assert.equal(saved.count, 2);
    assert.deepEqual(saved.selected.map((c: any) => c.text), ["one", "two"]);
    const db = new DatabaseSync(path);
    const rows = db.prepare("SELECT source FROM memories").all();
    assert.equal(rows.length, 2);
    const stored = JSON.parse(String(rows[0]!.source));
    assert.equal(stored.version, 2);
    assert.equal(stored.evidence.length, 2);
    assert.equal(JSON.stringify(stored).includes("source text"), false);
    db.close();
    const canceled = await start();
    const cancelRequest = requestFor(canceled, "request-2");
    await hooks["agent.permission.before"]!({ agent, request: cancelRequest }, hookContext);
    await hooks["agent.permission.after"]!({ agent, requestId: cancelRequest.id, resolution: { behavior: "deny" } }, hookContext);
    assert.equal((await status(canceled.proposalId)).status, "canceled");
    const changed = await start();
    const changedRequest = requestFor(changed, "request-3");
    await hooks["agent.permission.before"]!({ agent, request: changedRequest }, hookContext);
    currentProject = "different";
    await hooks["agent.permission.after"]!({ agent, requestId: changedRequest.id, resolution: answer }, hookContext);
    assert.equal((await status(changed.proposalId)).status, "failed");
    currentProject = "project-a";
    const attached = await start();
    const attachedRequest = requestFor(attached, "request-attach");
    await hooks["agent.permission.before"]!({ agent, request: attachedRequest }, hookContext);
    parentAgentId = "new-parent";
    await hooks["agent.permission.after"]!({ agent, requestId: attachedRequest.id, resolution: answer }, hookContext);
    assert.equal((await status(attached.proposalId)).status, "failed");
    await assert.rejects(start, /Child sessions/);
    parentAgentId = undefined;
    const aborted = await start();
    const abortRequest = requestFor(aborted, "request-4");
    await hooks["agent.permission.before"]!({ agent, request: abortRequest }, hookContext);
    onSource = () => signal.abort();
    await hooks["agent.permission.after"]!({ agent, requestId: abortRequest.id, resolution: answer }, hookContext);
    assert.equal((await status(aborted.proposalId)).status, "failed");
    const check = new DatabaseSync(path);
    assert.equal(check.prepare("SELECT count(*) AS n FROM memories").get()?.n, 2);
    check.close();
    assert.equal(appendCalls, 0);
  } finally { await cleanup?.(); rmSync(dir, { recursive: true, force: true }); }
});

const host = { kind: "host" as const, id: "host-a" };
const evidence = [{ candidateId: "a", requestId: "request", stage: "answer", fingerprint: "fingerprint" }];

function withService(run: (service: MemoryService, path: string, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const service = new MemoryService();
  try { run(service, join(dir, "memory.sqlite"), dir); } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
}

function approve(service: MemoryService, text: string, confirmationId: string) {
  const candidate = { id: "a", text, scope: host };
  const p = service.propose(context, source, [candidate]);
  service.confirm("agent", p.id, 1, confirmationId, [candidate], context, evidence);
  return service.search("approved", "").memories.find((item) => item.text === text)!;
}

function checkIndexes(path: string) {
  const db = new DatabaseSync(path);
  try { for (const fts of ["memories_fts", "auto_memories_fts"]) db.prepare(`INSERT INTO ${fts}(${fts}, rank) VALUES ('integrity-check', 1)`).run(); }
  finally { db.close(); }
}

test("a legacy database gains search indexes and WAL without changing stored rows", () => withService((service, path) => {
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE confirmations (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE memories (id TEXT PRIMARY KEY, text TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, source TEXT NOT NULL, confirmation_id TEXT NOT NULL);
    CREATE TABLE auto_memories (host_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
      text TEXT NOT NULL, normalized TEXT NOT NULL, source TEXT NOT NULL, UNIQUE (host_id, scope_kind, scope_id, normalized))`);
  legacy.prepare("INSERT INTO confirmations VALUES (?, ?)").run("legacy-id", "{}");
  legacy.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run("legacy", "Legacy approved entry", "host", "host-a", "legacy source", "legacy-id");
  legacy.prepare("INSERT INTO auto_memories VALUES (?, ?, ?, ?, ?, ?, ?)").run("host-a", "project", "project-a", "preference", "Legacy automatic entry", "legacy automatic entry", "{}");
  legacy.close();
  service.configure(path);
  assert.deepEqual(service.lookup([host]).memories, [{ id: "legacy", text: "Legacy approved entry", scope: host, source: "legacy source" }]);
  assert.deepEqual(service.search("approved", "approved entry").memories.map((item) => item.text), ["Legacy approved entry"]);
  assert.deepEqual(service.lookupAuto("host-a", { kind: "project", id: "project-a" }, "automatic").map((row) => ({ ...row })), [{ text: "Legacy automatic entry", kind: "preference", scope: "project" }]);
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(reader.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.ok(reader.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'memories_scope_idx'").get());
    assert.equal(reader.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?").get('"Legacy"')?.n, 1);
    assert.equal(reader.prepare("SELECT count(*) AS n FROM auto_memories_fts WHERE auto_memories_fts MATCH ?").get('"legacy"')?.n, 1);
  } finally { reader.close(); }
  checkIndexes(path);
  service.configure(path);
  const second = new MemoryService();
  try { second.configure(path); } finally { second.close(); }
  assert.equal(service.search("approved", "Legacy").total, 1);
  assert.equal(service.search("auto", "Legacy").total, 1);
  checkIndexes(path);
  assert.equal(service.status({ configuredPath: path, lastError: null, autoMemory: { learn: false, use: false } }).journalMode, "wal");
}));

test("searches require every word with short, case, width, quote and supplementary-plane inputs", () => withService((service, path) => {
  service.configure(path);
  const texts = ["한글 검색 테스트", "ABC upper case", "ＡＢＣ 전각 문자", `quote "x" it's *star* -dash key:value`, "😀😀😀 emoji", "alpha begins here and the far end has omega"];
  const db = new DatabaseSync(path);
  try {
    db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("c", "{}");
    texts.forEach((text, i) => db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run(`m${i}`, text, "host", "host-a", "legacy", "c"));
  } finally { db.close(); }
  const found = (query: string) => service.search("approved", query).memories.map((item) => texts.indexOf(item.text)).sort();
  for (const [query, expected] of [["검색", [0]], ["한글 테스트", [0]], ["검색테", []], ["abc", [1]], ["AB", [1]], ["ABC AB", [1]], ["ab cas", [1]],
    ["ＡＢＣ", [2]], ["전각", [2]], ['"x"', [3]], ["it's", [3]], ["*star*", [3]], ["-dash", [3]], ["key:value", [3]], ['"', [3]], [":", [3]], ["'", [3]],
    ["😀😀😀", [4]], ["😀😀", [4]], ["😀", [4]], ["alpha omega", [5]], ["omega alpha", [5]], ["alpha zzz", []], ["", [0, 1, 2, 3, 4, 5]]] as const) {
    assert.deepEqual(found(query), expected, query);
  }
  const page = service.search("approved", "", 2);
  assert.deepEqual({ total: page.total, truncated: page.truncated, texts: page.memories.map((item) => item.text) }, { total: 6, truncated: true, texts: [texts[5], texts[4]] });
  service.saveAuto("host-a", { kind: "project", id: "p" }, "preference", "Use ＡＢＣ format for logs.", normalized("Use ＡＢＣ format for logs."), "{}");
  for (const query of ["ＡＢＣ", "abc", "Ab", "FORMAT logs"]) assert.equal(service.search("auto", query).total, 1, query);
  assert.equal(service.search("auto", "format zzz").total, 0);
  checkIndexes(path);
}));

test("automatic lookup keeps local-first newest order and the five-entry limit", () => withService((service, path) => {
  service.configure(path);
  const local = { kind: "project", id: "p" };
  const save = (scope: { kind: string; id: string }, text: string) => service.saveAuto("host-a", scope, "preference", text, normalized(text), "{}");
  for (const n of [1, 2, 3, 4]) save(local, `Include item ${n} in failure reports.`);
  for (const n of [1, 2, 3]) save({ kind: "host", id: "host-a" }, `Include host ${n} in failure reports.`);
  save({ kind: "project", id: "q" }, "Include other project in failure reports.");
  assert.deepEqual(service.lookupAuto("host-a", local, "failure reports").map((row) => ({ ...row })), [4, 3, 2, 1].map((n) => ({ text: `Include item ${n} in failure reports.`, kind: "preference", scope: "project" }))
    .concat({ text: "Include host 3 in failure reports.", kind: "preference", scope: "host" }));
  assert.deepEqual(service.lookupAuto("host-a", local, "HOST reports").map((row) => row.text), [3, 2, 1].map((n) => `Include host ${n} in failure reports.`));
  assert.deepEqual(service.lookupAuto("host-a", local, "in 2").map((row) => row.text), ["Include item 2 in failure reports.", "Include host 2 in failure reports."]);
  assert.deepEqual(service.lookupAuto("host-b", local, "failure"), []);
}));

test("automatic startup filters unsafe and unknown sources before the limit and keeps styles separate", () => withService((service, path) => {
  service.configure(path);
  const host = { kind: "host", id: "host-a" };
  const local = { kind: "project", id: "project-a" };
  const source = JSON.stringify({ format: "paseo-smem-auto", version: 1, savedId: "private" });
  const save = (scope: typeof host, text: string, origin = source) =>
    service.saveAuto(host.id, scope, "preference", text, normalized(text), origin);
  save(local, "List the active branch.");
  save(host, "한국어로");
  for (let i = 1; i <= 5; i++) save(host, `Report summary ${i}`);
  save(host, "Old free text", "legacy");
  save({ kind: "project", id: "other" }, "Unrelated project");
  for (let i = 1; i <= 5; i++) save(host, `Include the password ${i}`);
  assert.deepEqual(service.startupAuto(host.id, local), {
    styles: ["한국어로"],
    memories: [
      { kind: "preference", scope: "project", text: "List the active branch." },
      ...[5, 4, 3, 2].map(n => ({ kind: "preference", scope: "host", text: `Report summary ${n}` })),
    ],
  });
  assert.equal(service.lookupAuto(host.id, local, "password").length, 0);
  assert.equal(service.lookupAuto(host.id, local, "Old free").length, 1);
  assert.deepEqual(service.startupAuto("host-b", local), { styles: [], memories: [] });
}));

test("editing an approved memory excludes it from startup and keeps one original source", () => withService((service, path) => {
  service.configure(path);
  const item = approve(service, "Report the failing test name.", "c1");
  if (item.kind !== "approved") return assert.fail("approved memory expected");
  assert.deepEqual([item.startup, item.edited], [true, false]);
  assert.deepEqual(service.startupInstructions("host-a"), ["Report the failing test name."]);
  const original = service.lookup([host]).memories[0]!.source;
  const target = { generation: service.search("approved", "").generation, id: item.id, expectedText: item.text, expectedSourceHash: item.sourceHash };
  assert.deepEqual(service.editApproved(target, "Report the failing trace name."), { status: "updated" });
  assert.deepEqual(service.lookup([host]).memories.map((row) => row.text), ["Report the failing trace name."]);
  assert.deepEqual(service.startupInstructions("host-a"), []);
  assert.deepEqual(service.search("approved", "trace").memories.map((row) => [row.text, row.startup, row.edited]), [["Report the failing trace name.", false, true]]);
  assert.equal(service.search("approved", "test name").total, 0);
  assert.deepEqual(JSON.parse(service.lookup([host]).memories[0]!.source), { format: "paseo-smem-source", version: 3, verification: "settings-edit", original });
  const once = service.search("approved", "trace").memories[0]!;
  assert.deepEqual(service.editApproved({ ...target, expectedText: once.text, expectedSourceHash: once.sourceHash }, "Report the trace id."), { status: "updated" });
  assert.equal(JSON.parse(service.lookup([host]).memories[0]!.source).original, original);
  assert.deepEqual(service.editApproved(target, "stale"), { status: "conflict" });
  const db = new DatabaseSync(path);
  try { db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run("legacy", "Legacy text", "host", "host-a", "legacy source", "c1"); } finally { db.close(); }
  const legacyItem = service.search("approved", "Legacy").memories[0]!;
  assert.deepEqual(service.editApproved({ ...target, id: "legacy", expectedText: "Legacy text", expectedSourceHash: legacyItem.sourceHash }, "Legacy edited"), { status: "updated" });
  const legacy = service.lookup([host]).memories.find((row) => row.id === "legacy")!;
  assert.equal(JSON.parse(legacy.source).original, "legacy source");
  assert.deepEqual(service.editApproved({ ...target, id: "missing" }, "x"), { status: "not_found" });
  checkIndexes(path);
}));

test("editing an automatic memory updates normalized search text and rejects unsafe or duplicate text", () => withService((service, path) => {
  service.configure(path);
  const scope = { kind: "project", id: "p" };
  const save = (text: string) => service.saveAuto("host-a", scope, "preference", text, normalized(text), JSON.stringify({ format: "paseo-smem-auto", version: 1, refs: [] }));
  save("Include failing test names in reports.");
  save("Keep summaries brief.");
  const page = service.search("auto", "failing");
  const item = page.memories[0]!;
  if (item.kind !== "auto") return assert.fail("automatic memory expected");
  const target = { generation: page.generation, rowid: item.rowid, hostId: item.hostId, scope: item.scope, expectedText: item.text, expectedSourceHash: item.sourceHash };
  assert.equal(service.editAuto(target, "Use the password in reports.").status, "invalid");
  assert.deepEqual(service.editAuto(target, "Include trace IDs in reports."), { status: "updated" });
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT normalized, source FROM auto_memories WHERE rowid = ?").get(item.rowid)!;
    assert.equal(row.normalized, "include trace ids in reports.");
    assert.deepEqual(JSON.parse(String(row.source)), { format: "paseo-smem-auto", version: 2, verification: "settings-edit", original: JSON.stringify({ format: "paseo-smem-auto", version: 1, refs: [] }) });
  } finally { db.close(); }
  assert.deepEqual(service.lookupAuto("host-a", scope, "trace ids").map((row) => row.text), ["Include trace IDs in reports."]);
  assert.deepEqual(service.lookupAuto("host-a", scope, "failing"), []);
  const edited = { ...target, expectedText: "Include trace IDs in reports.", expectedSourceHash: service.search("auto", "trace").memories[0]!.sourceHash };
  assert.deepEqual(service.editAuto(edited, "INCLUDE  trace ids in reports."), { status: "updated" });
  const other = service.search("auto", "brief").memories[0]!;
  if (other.kind !== "auto") return assert.fail("automatic memory expected");
  assert.deepEqual(service.editAuto({ ...target, rowid: other.rowid, expectedText: other.text, expectedSourceHash: other.sourceHash }, "Include trace IDs in reports."), { status: "duplicate" });
  assert.deepEqual(service.search("auto", "").memories.map((row) => [row.text, row.edited]), [["Keep summaries brief.", false], ["INCLUDE  trace ids in reports.", true]]);
  checkIndexes(path);
}));

test("deletion keeps confirmations, prevents restoration and rejects stale targets", () => withService((service, path) => {
  service.configure(path);
  const candidate = { id: "a", text: "Delete me.", scope: host };
  const p = service.propose(context, source, [candidate]);
  service.confirm("agent", p.id, 1, "c1", [candidate], context, evidence);
  const page = service.search("approved", "");
  const item = page.memories[0]!;
  if (item.kind !== "approved") return assert.fail("approved memory expected");
  const target = { generation: page.generation, id: item.id, expectedText: item.text, expectedSourceHash: item.sourceHash };
  assert.deepEqual(service.deleteApproved({ ...target, expectedText: "other" }), { status: "conflict" });
  assert.deepEqual(service.deleteApproved(target), { status: "deleted" });
  assert.deepEqual(service.deleteApproved(target), { status: "not_found" });
  assert.deepEqual(service.lookup([host]).memories, []);
  assert.equal(service.confirm("agent", p.id, 1, "c1", [candidate], context, evidence), 1);
  assert.deepEqual(service.lookup([host]).memories, []);
  const db = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM confirmations").get()?.n, 1); } finally { db.close(); }

  const scope = { kind: "project", id: "p" };
  const save = (text: string, origin = "{}") => service.saveAuto("host-a", scope, "preference", text, normalized(text), origin);
  save("First automatic memory.");
  save("Second automatic memory.", JSON.stringify({ turnId: "turn-1" }));
  const autos = service.search("auto", "second");
  const second = autos.memories[0]!;
  if (second.kind !== "auto") return assert.fail("automatic memory expected");
  const stale = { generation: autos.generation, rowid: second.rowid, hostId: second.hostId, scope: second.scope, expectedText: second.text, expectedSourceHash: second.sourceHash };
  assert.deepEqual(service.deleteAuto({ ...stale, hostId: "host-b" }), { status: "not_found" });
  assert.deepEqual(service.deleteAuto(stale), { status: "deleted" });
  assert.equal(save("Second automatic memory.", JSON.stringify({ turnId: "turn-2" })), "saved");
  const relearned = service.search("auto", "second");
  const again = relearned.memories[0]!;
  if (again.kind !== "auto") return assert.fail("automatic memory expected");
  assert.deepEqual([again.rowid, again.text, relearned.generation], [second.rowid, second.text, autos.generation]);
  assert.deepEqual(service.deleteAuto(stale), { status: "conflict" });
  assert.deepEqual(service.editAuto(stale, "Changed automatic memory."), { status: "conflict" });
  const fresh = { ...stale, expectedSourceHash: again.sourceHash };
  const reopened = new MemoryService();
  try {
    reopened.configure(path);
    assert.deepEqual(reopened.deleteAuto(fresh), { status: "conflict" });
    assert.deepEqual(reopened.editAuto(fresh, "Changed automatic memory."), { status: "conflict" });
    service.configure(path);
    assert.deepEqual(service.deleteAuto(fresh), { status: "conflict" });
    assert.deepEqual(reopened.deleteAuto({ ...fresh, generation: reopened.search("auto", "").generation }), { status: "deleted" });
  } finally { reopened.close(); }
  checkIndexes(path);
}));

test("a rejected WAL switch keeps the existing database and skips the ready callback", () => withService((service, path, dir) => {
  service.configure(path);
  approve(service, "Kept entry", "c1");
  const prepare = DatabaseSync.prototype.prepare;
  let ready = false;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    return prepare.call(this, sql === "PRAGMA journal_mode = WAL" ? "SELECT 'delete' AS journal_mode" : sql);
  };
  try { assert.throws(() => service.configure(join(dir, "other.sqlite"), () => { ready = true; }), /WAL mode could not be enabled \(journal_mode=delete\)/); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(ready, false);
  assert.deepEqual(service.lookup([host]).memories.map((row) => row.text), ["Kept entry"]);
  assert.equal(service.status({ configuredPath: null, lastError: null, autoMemory: { learn: false, use: false } }).connectedPath, path);
}));

test("approved short words fold non-ASCII case like the trigram index", () => withService((service, path) => {
  service.configure(path);
  approve(service, "ÉCOLE 테스트", "c1");
  approve(service, "ΦΩΣ 테스트", "c2");
  for (const query of ["éco", "école", "éc", "ÉC", "é"]) assert.deepEqual(service.search("approved", query).memories.map((item) => item.text), ["ÉCOLE 테스트"], query);
  for (const query of ["φωσ", "ΦΩΣ", "ωσ", "ΩΣ"]) assert.deepEqual(service.search("approved", query).memories.map((item) => item.text), ["ΦΩΣ 테스트"], query);
  assert.equal(service.search("approved", "éx").total, 0);
}));

test("status reports unconfigured, failed reopen, connected and weekly table states", () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const configPath = join(dir, "settings.json");
  const path = join(dir, "memory.sqlite");
  const handlers: Record<string, (...args: any[]) => any> = {};
  const server = { addHook: () => {}, handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; } } as unknown as PluginServerContext;
  let cleanup = contributeMemory(server, configPath);
  try {
    assert.deepEqual(handlers["memory.status"]!({}), { configuredPath: null, lastError: null, autoMemory: { learn: false, use: false }, connectedPath: null, connected: false,
      generation: null, journalMode: null, busyTimeoutMs: 3000, ftsReady: false, counts: null, weekly: null });
    cleanup();
    writeFileSync(configPath, JSON.stringify({ databasePath: join(dir, "missing.sqlite"), autoMemory: { learn: true, use: false } }));
    cleanup = contributeMemory(server, configPath);
    const failed = handlers["memory.status"]!({});
    assert.deepEqual([failed.connected, failed.configuredPath, failed.autoMemory], [false, join(dir, "missing.sqlite"), { learn: true, use: false }]);
    assert.match(failed.lastError, /ENOENT|no such file/i);
    handlers["memory.database"]!({ path });
    const db = new DatabaseSync(path);
    try {
      db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("c", "{}");
      const insert = db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)");
      insert.run("startup", "Startup entry", "host", "host-a", JSON.stringify({ verification: "native-question-response", evidence: ["e"] }), "c");
      insert.run("plain", "Plain entry", "project", "project-a", "legacy", "c");
    } finally { db.close(); }
    const connected = handlers["memory.status"]!({});
    assert.match(connected.generation, /^[0-9a-f-]{36}$/);
    assert.deepEqual({ ...connected }, { configuredPath: path, lastError: null, autoMemory: { learn: true, use: false }, connectedPath: path, connected: true, generation: connected.generation,
      journalMode: "wal", busyTimeoutMs: 3000, ftsReady: true, counts: { approved: 2, startup: 1, pinned: 0, auto: 0 }, weekly: { runs: null, memories: null, latest: null } });
    const weekly = new DatabaseSync(path);
    try {
      weekly.exec(`CREATE TABLE weekly_review_runs (week TEXT PRIMARY KEY, scanned_at_ms INTEGER NOT NULL, notes_read INTEGER NOT NULL, saved INTEGER NOT NULL, selection TEXT NOT NULL);
        CREATE TABLE weekly_memories (id TEXT PRIMARY KEY, week TEXT NOT NULL, text TEXT NOT NULL, source_path TEXT NOT NULL, source_hash TEXT NOT NULL);
        INSERT INTO weekly_review_runs VALUES ('2026-11-30', 1, 2, 0, 'criteria_unset'), ('2026-12-07', 3, 4, 1, 'applied');
        INSERT INTO weekly_memories VALUES ('w', '2026-12-07', 'Weekly entry', 'Report/a.md', 'hash')`);
    } finally { weekly.close(); }
    assert.deepEqual(handlers["memory.status"]!({}).weekly, { runs: 2, memories: 1, latest: { week: "2026-12-07", selection: "applied" } });
    const listed = handlers["memory.search"]!({ kind: "approved", query: "entry" });
    assert.equal(listed.total, 2);
    const [startup, plain] = ["startup", "plain"].map((id) => listed.memories.find((item: { id: string }) => item.id === id));
    assert.deepEqual(handlers["memory.edit"]!({ kind: "approved", generation: listed.generation, id: "startup", expectedText: startup.text, expectedSourceHash: startup.sourceHash, text: "Edited entry" }), { status: "updated" });
    assert.deepEqual(handlers["memory.status"]!({}).counts, { approved: 2, startup: 0, pinned: 0, auto: 0 });
    assert.deepEqual(handlers["memory.delete"]!({ kind: "approved", generation: listed.generation, id: "plain", expectedText: "Plain entry", expectedSourceHash: plain.sourceHash }), { status: "deleted" });
    assert.equal(handlers["memory.search"]!({ kind: "approved", query: "" }).total, 1);
    writeFileSync(configPath, "{ broken");
    const unreadable = handlers["memory.status"]!({});
    assert.deepEqual([unreadable.connected, unreadable.connectedPath, unreadable.configuredPath, unreadable.autoMemory], [true, path, null, { learn: false, use: false }]);
    assert.match(unreadable.lastError, /Settings file could not be read/);
    cleanup();
    cleanup = contributeMemory(server, configPath);
    const broken = handlers["memory.status"]!({});
    assert.deepEqual([broken.connected, broken.configuredPath, broken.counts], [false, null, null]);
    assert.match(broken.lastError, /Settings file could not be read/);
  } finally { cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

function toolHarness(dir: string) {
  const hooks: Record<string, (...args: any[]) => any> = {};
  const handlers: Record<string, (...args: any[]) => any> = {};
  const server = {
    addHook: (name: string, fn: (...args: any[]) => any) => { hooks[name] = fn; },
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  const cleanup = contributeMemory(server, join(dir, "settings.json"));
  const handle = { id: "agent", address: { serverId: "host-a" }, workspaceId: "workspace-a", cwd: null, refresh: async () => ({ agent: {} }) };
  const paseo = {
    agents: { ref: () => handle },
    workspaces: { ref: (id: string) => ({ refresh: async () => id === "workspace-a" ? { projectId: "project-a", name: "Workspace A" } : null }) },
    hosts: { list: async () => ({ self: { serverId: "host-a", label: "Host A" }, hosts: [] }) },
    projects: { list: async () => ({ projects: [{ projectId: "project-a" }] }) },
  };
  return { hooks, handlers, paseo, cleanup };
}

function approvedTarget(service: MemoryService, text: string) {
  const page = service.search("approved", "");
  const item = page.memories.find((entry) => entry.text === text);
  if (item?.kind !== "approved") throw new Error(`approved memory expected: ${text}`);
  return { generation: page.generation, id: item.id, expectedText: item.text, expectedSourceHash: item.sourceHash };
}

test("memory_lookup caps results, requires every word and reports verification instead of source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const path = join(dir, "memory.sqlite");
  const h = toolHarness(dir);
  try {
    h.handlers["memory.database"]!({ path });
    const db = new DatabaseSync(path);
    try {
      db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("c", "{}");
      const insert = db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)");
      for (let i = 0; i < 22; i++) insert.run(`h${i}`, `Host entry ${i}`, "host", "host-a", "legacy", "c");
      insert.run("native", "Native approved alpha", "host", "host-a", JSON.stringify({ verification: "native-question-response", evidence: ["e"] }), "c");
      insert.run("edited", "Edited alpha note", "host", "host-a", JSON.stringify({ verification: "settings-edit", original: "legacy" }), "c");
      insert.run("created", "Created alpha ab", "host", "host-a", JSON.stringify({ verification: "settings-create" }), "");
      insert.run("ws", "Workspace only entry", "workspace", "workspace-a", "legacy", "");
      insert.run("other-ws", "Other workspace entry", "workspace", "workspace-b", "legacy", "");
    } finally { db.close(); }
    const tools = (await h.hooks["agent.open.before"]!({ request: { agentId: "agent", tools: [] } }, { paseo: h.paseo })).tools;
    const lookup = tools.find((tool: { name: string }) => tool.name === "memory_lookup");
    const call = async (input: object) => (await lookup.execute(lookupInput.parse(input), { agent: { id: "agent" }, paseo: h.paseo })).structuredContent;
    const all = await call({ scopes: ["host", "host"] });
    assert.deepEqual([all.total, all.truncated, all.memories.length, all.memories[0].id], [25, true, 20, "created"]);
    assert.equal(all.memories.some((entry: object) => "source" in entry), false);
    assert.deepEqual((await call({ scopes: ["host"], query: "alpha" })).memories.map((entry: { id: string; verification: string }) => [entry.id, entry.verification]),
      [["created", "settings-create"], ["edited", "settings-edit"], ["native", "native-question-response"]]);
    assert.deepEqual((await call({ scopes: ["host"], query: "ab ALPHA" })).memories.map((entry: { id: string }) => entry.id), ["created"]);
    const capped = await call({ scopes: ["host"], query: "entry 2", limit: 1 });
    assert.deepEqual([capped.total, capped.truncated, capped.memories.map((entry: { id: string; verification: string }) => [entry.id, entry.verification])], [4, true, [["h21", "legacy"]]]);
    assert.deepEqual((await call({ scopes: ["workspace"] })).memories.map((entry: { id: string; scope: object }) => [entry.id, entry.scope]), [["ws", { kind: "workspace", id: "workspace-a" }]]);
    assert.equal(lookupInput.safeParse({ scopes: ["host"], limit: 51 }).success, false);
    assert.equal(proposeInput.safeParse({ action: "propose", locator: source.locator, candidates: [{ id: "a", text: "x", scopeKind: "workspace" }, { id: "b", text: "y", scopeKind: "host" }] }).success, false);
  } finally { await h.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("startup pins replace automatic selection per host and fall back when none remain", () => withService((service, path) => {
  service.configure(path);
  for (const n of [1, 2, 3, 4, 5, 6]) approve(service, `Native ${n}`, `c${n}`);
  const db = new DatabaseSync(path);
  try {
    const insert = db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)");
    insert.run("legacy", "Legacy host", "host", "host-a", "legacy", "c1");
    insert.run("other", "Other host native", "host", "host-b", JSON.stringify({ verification: "native-question-response", evidence: ["e"] }), "c1");
  } finally { db.close(); }
  assert.deepEqual(service.startupInstructions("host-a"), ["Native 6", "Native 5", "Native 4", "Native 3", "Native 2"]);
  assert.deepEqual(service.pin(approvedTarget(service, "Native 1"), true), { status: "pinned" });
  assert.deepEqual(service.startupInstructions("host-a"), ["Native 1"]);
  assert.deepEqual(service.startupInstructions("host-b"), ["Other host native"]);
  const flags = (text: string) => {
    const item = service.search("approved", "").memories.find((entry) => entry.text === text);
    return item?.kind === "approved" ? [item.startup, item.pinned, item.pinnable, item.created] : [];
  };
  assert.deepEqual([flags("Native 1"), flags("Native 6"), flags("Legacy host"), flags("Other host native")], [[true, true, true, false], [false, false, true, false], [false, false, false, false], [true, false, true, false]]);
  assert.deepEqual(service.pin(approvedTarget(service, "Legacy host"), true), { status: "ineligible" });
  const counts = () => service.status({ configuredPath: path, lastError: null, autoMemory: { learn: false, use: false } }).counts;
  assert.deepEqual(counts(), { approved: 8, startup: 2, pinned: 1, auto: 0 });
  const { generation } = service.search("approved", "");
  assert.equal(service.createApproved(generation, { kind: "host", id: "host-a" }, "Created pin", true).status, "created");
  assert.deepEqual(flags("Created pin"), [true, true, true, true]);
  assert.deepEqual(service.startupInstructions("host-a"), ["Created pin", "Native 1"]);
  for (const n of [2, 3, 4]) assert.deepEqual(service.pin(approvedTarget(service, `Native ${n}`), true), { status: "pinned" });
  assert.deepEqual(service.pin(approvedTarget(service, "Native 5"), true), { status: "limit_reached" });
  assert.deepEqual(service.pin(approvedTarget(service, "Native 1"), true), { status: "pinned" });
  assert.deepEqual(service.createApproved(generation, { kind: "host", id: "host-a" }, "Over limit", true), { status: "limit_reached" });
  assert.equal(service.search("approved", "Over limit").total, 0);
  assert.equal(service.createApproved(generation, { kind: "host", id: "host-b" }, "Host B pin", true).status, "created");
  assert.deepEqual(service.startupInstructions("host-b"), ["Host B pin"]);
  assert.deepEqual(service.pin(approvedTarget(service, "Native 1"), false), { status: "unpinned" });
  assert.deepEqual(service.pin(approvedTarget(service, "Native 1"), false), { status: "unpinned" });
  const created = approvedTarget(service, "Created pin");
  assert.deepEqual(service.editApproved(created, "Created pin edited"), { status: "updated" });
  assert.equal(JSON.parse(service.lookup([host]).memories.find((entry) => entry.id === created.id)!.source).verification, "settings-create");
  assert.deepEqual(flags("Created pin edited"), [true, true, true, true]);
  assert.deepEqual(service.editApproved(approvedTarget(service, "Created pin edited"), "x".repeat(801)), { status: "updated", unpinned: true });
  const native2 = approvedTarget(service, "Native 2");
  assert.deepEqual(service.editApproved(native2, "Native 2 edited"), { status: "updated", unpinned: true });
  assert.deepEqual(service.pin(native2, true), { status: "conflict" });
  const native3 = approvedTarget(service, "Native 3");
  assert.deepEqual(service.deleteApproved(native3), { status: "deleted" });
  const reader = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(reader.prepare("SELECT count(*) AS n FROM startup_pins WHERE memory_id = ?").get(native3.id)?.n, 0); } finally { reader.close(); }
  assert.deepEqual(service.startupInstructions("host-a"), ["Native 4"]);
  assert.deepEqual(service.pin(approvedTarget(service, "Native 4"), false), { status: "unpinned" });
  assert.deepEqual(service.startupInstructions("host-a"), ["Native 6", "Native 5", "Native 4", "Native 1"]);
  assert.deepEqual(counts(), { approved: 9, startup: 5, pinned: 1, auto: 0 });
}));

test("memory.create resolves its target, honors the generation and caps pins at five", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const h = toolHarness(dir);
  try {
    h.handlers["memory.database"]!({ path: join(dir, "memory.sqlite") });
    const { generation } = h.handlers["memory.status"]!({});
    const create = (input: object) => h.handlers["memory.create"]!(input, { paseo: h.paseo });
    assert.equal((await create({ generation, scope: { kind: "host" }, text: "Direct host rule", pin: true })).status, "created");
    assert.deepEqual(await create({ generation, scope: { kind: "project", id: "missing" }, text: "Lost", pin: false }), { status: "missing_target" });
    assert.deepEqual(await create({ generation, scope: { kind: "workspace", id: "workspace-z" }, text: "Lost", pin: false }), { status: "missing_target" });
    assert.equal((await create({ generation, scope: { kind: "project", id: "project-a" }, text: "Project rule", pin: false })).status, "created");
    assert.equal((await create({ generation, scope: { kind: "workspace", id: "workspace-a" }, text: "Workspace rule", pin: false })).status, "created");
    assert.deepEqual(await create({ generation: "stale", scope: { kind: "host" }, text: "Stale", pin: false }), { status: "conflict" });
    for (let i = 0; i < 4; i++) assert.equal((await create({ generation, scope: { kind: "host" }, text: `Pinned ${i}`, pin: true })).status, "created");
    assert.deepEqual(await create({ generation, scope: { kind: "host" }, text: "Sixth pin", pin: true }), { status: "limit_reached" });
    const listed = h.handlers["memory.search"]!({ kind: "approved", query: "" });
    assert.deepEqual(listed.memories.map((entry: { scope: { kind: string; id: string }; created: boolean }) => [entry.scope.kind, entry.scope.id, entry.created]).slice(-3),
      [["workspace", "workspace-a", true], ["project", "project-a", true], ["host", "host-a", true]]);
    assert.equal(listed.total, 7);
    const opened = await h.hooks["agent.open.before"]!({ request: { agentId: "agent", reason: "create", purpose: "interactive", provider: "codex", tools: [], appendSystemPrompt: [] } }, { paseo: h.paseo });
    assert.match(opened.appendSystemPrompt.join("\n"), /Direct host rule/);
    const base = { generation, scope: { kind: "host" }, text: "Rule", pin: false };
    assert.equal(memoryCreate.input.safeParse({ ...base, scope: { kind: "project", id: "project-a" }, pin: true }).success, false);
    assert.equal(memoryCreate.input.safeParse({ ...base, text: "a".repeat(801) }).success, false);
    assert.equal(memoryCreate.input.safeParse({ ...base, text: `  ${"😀".repeat(800)}  ` }).success, true);
  } finally { await h.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("memory.search filters by scope before counting and limiting", () => withService((service, path) => {
  service.configure(path);
  const { generation } = service.search("approved", "");
  for (const [kind, id, text] of [["host", "host-a", "Host rule"], ["project", "p1", "Project one rule"], ["project", "p2", "Project two rule"], ["workspace", "w1", "Workspace rule"]]) {
    service.createApproved(generation, { kind: kind!, id: id! }, text!, false);
    service.saveAuto("host-a", { kind: kind!, id: id! }, "preference", text!, normalized(text!), "{}");
  }
  for (const kind of ["approved", "auto"] as const) {
    assert.equal(service.search(kind, "rule").total, 4);
    const projects = service.search(kind, "rule", 1, { kind: "project" });
    assert.deepEqual([projects.total, projects.truncated, projects.memories.map((entry) => entry.text)], [2, true, ["Project two rule"]]);
    assert.deepEqual(service.search(kind, "", 50, { kind: "project", id: "p1" }).memories.map((entry) => entry.text), ["Project one rule"]);
    assert.deepEqual(service.search(kind, "", 50, { kind: "workspace" }).memories.map((entry) => entry.text), ["Workspace rule"]);
  }
}));

test("an 800-character memory with a trailing newline is stored trimmed and stays pinned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-"));
  const h = toolHarness(dir);
  try {
    h.handlers["memory.database"]!({ path: join(dir, "memory.sqlite") });
    const { generation } = h.handlers["memory.status"]!({});
    const text = "가".repeat(800);
    assert.equal((await h.handlers["memory.create"]!({ generation, scope: { kind: "host" }, text: `${text}\n`, pin: true }, { paseo: h.paseo })).status, "created");
    assert.equal(h.handlers["memory.status"]!({}).counts.pinned, 1);
    assert.deepEqual(h.handlers["memory.search"]!({ kind: "approved", query: "" }).memories.map((entry: { text: string; pinned: boolean }) => [entry.text, entry.pinned]), [[text, true]]);
    const opened = await h.hooks["agent.open.before"]!({ request: { agentId: "agent", reason: "create", purpose: "interactive", provider: "codex", tools: [], appendSystemPrompt: [] } }, { paseo: h.paseo });
    assert.equal(opened.appendSystemPrompt.join("\n").includes(JSON.stringify([text])), true);
    const db = new DatabaseSync(join(dir, "memory.sqlite"));
    try { db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run("raw", `\t${text}\r\n`, "host", "host-a", JSON.stringify({ verification: "settings-create" }), ""); } finally { db.close(); }
    assert.equal(h.handlers["memory.search"]!({ kind: "approved", query: "" }).memories.find((entry: { id: string }) => entry.id === "raw").pinnable, true);
  } finally { await h.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});
