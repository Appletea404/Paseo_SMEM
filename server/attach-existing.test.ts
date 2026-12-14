import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { attachAgent, parentAgentLabel, parentServerLabel, preferences, preferencesChanged } from "../shared/agents.ts";
import { attachExistingAgent, labelArguments, registerAgents } from "./attach-existing.ts";
import { autoEligible, isChildSession } from "./auto-memory.ts";

type PaseoApi = PluginHandlerContext["paseo"];

const input = { parentId: "parent", childId: "child" };
function agent(id: string) {
  return { id, workspaceId: "workspace", title: id, provider: "codex", archivedAt: null as string | null,
    internal: false, background: false, labels: {} as Record<string, string>, serverId: "host", parentAgentId: null as string | null };
}

function fixture() {
  const parent = agent("parent"), child = agent("child"), ancestor = agent("ancestor");
  const records = new Map([parent, child, ancestor].map((row) => [row.id, row]));
  const writes: string[][] = [];
  const write = async (id: string, parentId: string, server: string) => {
    writes.push([id, parentId, server]);
    child.labels = { ...child.labels, [parentAgentLabel]: parentId, [parentServerLabel]: server };
  };
  const reads = new Map<string, number>();
  const changes = { before: (_id: string, _count: number) => {} };
  const paseo = { agents: { ref: (id: string) => ({
    address: { serverId: records.get(id)?.serverId ?? "host" },
    async refresh() {
      const count = (reads.get(id) ?? 0) + 1;
      reads.set(id, count);
      changes.before(id, count);
      return records.has(id) ? { agent: structuredClone(records.get(id)) } : null;
    },
  }) } } as unknown as PaseoApi;
  const link = () => attachExistingAgent(input, paseo, write);
  return { parent, child, ancestor, records, writes, write, changes, paseo, link };
}

test("attach changes only parent labels, verifies the result and keeps the child out of automatic memory", async () => {
  const f = fixture();
  f.child.labels = { project: "existing" };
  assert.deepEqual(await f.link(), { status: "attached", title: "child" });
  assert.equal(f.child.labels.project, "existing");
  assert.ok(isChildSession(f.child));
  assert.equal(autoEligible("codex", f.child), false);
  assert.equal(autoEligible("codex", f.parent), true);
  assert.deepEqual(await f.link(), { status: "attached", title: "child" });
  assert.deepEqual(f.writes, [["child", "parent", "host"]]);
});

test("invalid targets and cycles never reach the update command", async () => {
  type Case = [string, (f: ReturnType<typeof fixture>) => void];
  const cases: Case[] = [
    ["workspace", (f) => { f.child.workspaceId = "different"; }],
    ["workspace", (f) => { f.parent.workspaceId = ""; }],
    ["workspace", (f) => { f.child.serverId = "elsewhere"; }],
    ["unavailable", (f) => { f.records.delete("child"); }],
    ["unavailable", (f) => { f.parent.archivedAt = "archived"; }],
    ["unavailable", (f) => { f.child.internal = true; }],
    ["unavailable", (f) => { f.child.background = true; }],
    ["alreadyAttached", (f) => { f.child.parentAgentId = "other"; }],
    ["alreadyAttached", (f) => { f.child.labels[parentAgentLabel] = "other"; }],
    ["ancestor", (f) => { f.parent.labels[parentAgentLabel] = "missing"; }],
    ["ancestor", (f) => { f.parent.labels[parentServerLabel] = "other"; }],
    ["cycle", (f) => { f.parent.parentAgentId = "child"; }],
    ["cycle", (f) => { f.parent.labels[parentAgentLabel] = "ancestor"; f.ancestor.labels[parentAgentLabel] = "child"; }],
    ["cycle", (f) => { f.parent.labels[parentAgentLabel] = "ancestor"; f.ancestor.labels[parentAgentLabel] = "parent"; }],
    ["alreadyAttached", (f) => { f.changes.before = (id, n) => { if (id === "child" && n === 2) f.child.parentAgentId = "other"; }; }],
    ["ancestor", (f) => { f.changes.before = (id, n) => { if (id === "parent" && n === 2) f.parent.parentAgentId = "child"; }; }],
  ];
  for (const [expected, change] of cases) {
    const f = fixture();
    change(f);
    assert.equal((await f.link()).status, expected);
    assert.equal(f.writes.length, 0);
  }
  const f = fixture();
  assert.equal((await attachExistingAgent({ ...input, childId: "parent" }, f.paseo, f.write)).status, "self");
  assert.equal(f.writes.length, 0);
});

test("the RPC accepts only agent IDs and the CLI receives a separate argument for each label", () => {
  for (const childId of ["", "other id", "child,other", "child=other", "a/b", "a\nb"]) {
    assert.equal(attachAgent.input.safeParse({ ...input, childId }).success, false);
  }
  assert.equal(attachAgent.input.safeParse({ ...input, workspaceId: "another" }).success, false);
  assert.deepEqual(labelArguments("child", "parent", "host", "path with spaces"),
    ["agent", "update", "--json", "--home", "path with spaces", "--label", "paseo.parent-agent-id=parent",
      "--label", "paseo.parent-server-id=host", "--", "child"]);
  assert.ok(!labelArguments("child", "parent", "host").includes("--home"));
});

test("a failed command or unverified label change cannot report success", async () => {
  const f = fixture();
  assert.equal((await attachExistingAgent(input, f.paseo, async () => {})).status, "unverified");
  assert.equal((await attachExistingAgent(input, f.paseo, async () => { throw new Error("CLI failed"); })).status, "failed");
});

test("server settings gate existing pickers, stream changes and prevent concurrent graph updates", async () => {
  const f = fixture();
  const handlers: Record<string, (...args: any[]) => any> = {};
  let values = preferences.schema.parse({});
  const read = async () => ({ status: "ready", values, revision: "v1" });
  let listener: ((state: Awaited<ReturnType<typeof read>>) => void) | undefined;
  const server = {
    registerSettings: () => ({ read, subscribe: (fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; } }),
    handle: ({ name }: { name: string }, fn: (...args: any[]) => any) => { handlers[name] = fn; },
  } as unknown as PluginServerContext;
  registerAgents(server, f.write);
  const pushed: unknown[] = [];
  const stop = handlers[preferencesChanged.name]!({}, { signal: new AbortController().signal, push: async (v: unknown) => { pushed.push(v); } });
  await Promise.resolve();
  assert.deepEqual(pushed, [{ attachEnabled: true, english: false, order: "recent" }]);
  const submit = () => handlers[attachAgent.name]!(input, { paseo: f.paseo });
  values = { attachEnabled: false, english: true, order: "name" };
  listener!(await read());
  assert.deepEqual(pushed.at(-1), values);
  assert.deepEqual(await submit(), { status: "disabled" });
  values = { ...values, attachEnabled: true };
  const pending = submit();
  assert.deepEqual(await submit(), { status: "busy" });
  assert.equal((await pending).status, "attached");
  assert.equal(f.writes.length, 1);
  stop();
  assert.equal(listener, undefined);
});
