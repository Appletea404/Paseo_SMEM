import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { contributeMemory } from "../index.server.ts";
import { defaultRecapSettings } from "../shared/recaps.ts";

function harness(configPath: string) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  const hooks: Record<string, (...args: any[]) => any> = {};
  const server = {
    addHook: (name: string, fn: (...args: any[]) => any) => { hooks[name] = fn; },
    handle: (contract: { name: string }, fn: (...args: any[]) => any) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  return { handlers, hooks, cleanup: contributeMemory(server, configPath) };
}

const request = { agentId: "agent", provider: "codex", reason: "create", purpose: "interactive", tools: [], appendSystemPrompt: ["existing instructions"] };
const environment = { paseo: { agents: { ref: () => ({ address: { serverId: "host-a" } }) } } };

test("new interactive agents load only approved instructions from their host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-startup-"));
  const path = join(dir, "memory.sqlite");
  const { handlers, hooks, cleanup } = harness(join(dir, "settings.json"));
  try {
    handlers["memory.database"]!({ path });
    const db = new DatabaseSync(path);
    try {
      const approval = JSON.stringify({ verification: "native-question-response", evidence: [{ candidateId: "candidate" }] });
      db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("approved", "{}");
      const insert = db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)");
      insert.run("style", "Confirm test scope before claiming success.", "host", "host-a", approval, "approved");
      insert.run("project", "Excluded project context", "project", "project-a", approval, "approved");
      insert.run("other", "Excluded other host", "host", "host-b", approval, "approved");
      insert.run("legacy", "Excluded legacy item", "host", "host-a", "legacy", "approved");
      insert.run("no-proof", "Excluded missing confirmation", "host", "host-a", approval, "missing");
    } finally { db.close(); }
    const opened = await hooks["agent.open.before"]!({ request }, environment);
    assert.deepEqual(opened.tools.map((t: { name: string }) => t.name), ["memory_propose", "memory_lookup"]);
    assert.equal(opened.appendSystemPrompt[0], "existing instructions");
    assert.match(opened.appendSystemPrompt[1], /Confirm test scope before claiming success/);
    assert.doesNotMatch(opened.appendSystemPrompt[1], /Excluded/);
    for (const change of [{ reason: "resume" }, { reason: "refresh" }, { purpose: "history" }]) {
      const result = await hooks["agent.open.before"]!({ request: { ...request, ...change } }, environment);
      assert.deepEqual(result.appendSystemPrompt, request.appendSystemPrompt);
    }
  } finally { await cleanup?.(); rmSync(dir, { recursive: true, force: true }); }
});

test("an unconfigured database does not stop a new agent or replace its instructions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-startup-"));
  const { hooks, cleanup } = harness(join(dir, "settings.json"));
  try {
    const opened = await hooks["agent.open.before"]!({ request }, environment);
    assert.deepEqual(opened.appendSystemPrompt, request.appendSystemPrompt);
    assert.equal(opened.tools.length, 2);
  } finally { await cleanup?.(); rmSync(dir, { recursive: true, force: true }); }
});

test("explicit database configuration survives plugin reopen without changing the database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-startup-"));
  const databasePath = join(dir, "memory.sqlite");
  const configPath = join(dir, "settings.json");
  try {
    const first = harness(configPath);
    try {
      first.handlers["memory.database"]!({ path: databasePath });
      const db = new DatabaseSync(databasePath);
      try {
        db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("approval", "{}");
        db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run("one", "Retained preference", "host", "host-a", JSON.stringify({ verification: "native-question-response", evidence: ["one"] }), "approval");
      } finally { db.close(); }
    } finally { await first.cleanup?.(); }
    const reopened = harness(configPath);
    try {
      const result = await reopened.hooks["agent.open.before"]!({ request }, environment);
      assert.match(result.appendSystemPrompt[1], /Retained preference/);
    } finally { await reopened.cleanup?.(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("child sessions get no startup memories and no proposal tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-startup-"));
  const path = join(dir, "memory.sqlite");
  const { handlers, hooks, cleanup } = harness(join(dir, "settings.json"));
  try {
    handlers["memory.database"]!({ path });
    const db = new DatabaseSync(path);
    try {
      db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("approved", "{}");
      db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run("style", "Approved host preference", "host", "host-a", JSON.stringify({ verification: "native-question-response", evidence: ["e"] }), "approved");
    } finally { db.close(); }
    assert.match((await hooks["agent.open.before"]!({ request }, environment)).appendSystemPrompt[1], /Approved host preference/);
    for (const change of [{ parentAgentId: "parent" }, { labels: { "paseo.parent-agent-id": "parent" } }, { labels: { "paseo.parent-server-id": "server" } }]) {
      const opened = await hooks["agent.open.before"]!({ request: { ...request, ...change } }, environment);
      assert.deepEqual(opened.tools.map((t: { name: string }) => t.name), ["memory_lookup"]);
      assert.deepEqual(opened.appendSystemPrompt, request.appendSystemPrompt);
    }
    const cached = { paseo: { agents: { ref: () => ({ address: { serverId: "host-a" }, current: () => ({ parentAgentId: "parent", labels: {} }) }) } } };
    const opened = await hooks["agent.open.before"]!({ request }, cached);
    assert.deepEqual(opened.tools.map((t: { name: string }) => t.name), ["memory_lookup"]);
    assert.deepEqual(opened.appendSystemPrompt, request.appendSystemPrompt);
  } finally { await cleanup?.(); rmSync(dir, { recursive: true, force: true }); }
});

test("child sessions found only through the cached agent get no automatic memory tools or startup memories", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-startup-"));
  const path = join(dir, "memory.sqlite");
  const { handlers, hooks, cleanup } = harness(join(dir, "settings.json"));
  try {
    handlers["memory.database"]!({ path });
    handlers["memory.auto-settings"]!({ learn: true, use: true });
    const db = new DatabaseSync(path);
    try {
      db.prepare("INSERT INTO confirmations VALUES (?, ?)").run("approved", "{}");
      db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run("style", "Approved host preference", "host", "host-a", JSON.stringify({ verification: "native-question-response", evidence: ["e"] }), "approved");
    } finally { db.close(); }
    const open = (agent: object | null) => hooks["agent.open.before"]!({ request }, { paseo: { agents: { ref: () => ({ address: { serverId: "host-a" }, current: () => agent }) } } });
    for (const agent of [{ parentAgentId: "parent", labels: {} }, { parentAgentId: null, labels: { "paseo.parent-agent-id": "parent" } }, { parentAgentId: null, labels: { "paseo.parent-server-id": "server" } }]) {
      const opened = await open(agent);
      assert.deepEqual(opened.tools.map((t: { name: string }) => t.name), ["memory_lookup"]);
      assert.deepEqual(opened.appendSystemPrompt, request.appendSystemPrompt);
    }
    for (const agent of [null, { parentAgentId: null, labels: {} }]) {
      const topLevel = await open(agent);
      assert.deepEqual(topLevel.tools.map((t: { name: string }) => t.name), ["memory_propose", "memory_lookup", "memory_auto_lookup", "memory_auto_learn"]);
      assert.match(topLevel.appendSystemPrompt.join("\n"), /Approved host preference/);
    }
  } finally { await cleanup?.(); rmSync(dir, { recursive: true, force: true }); }
});

test("damaged recap settings fall back to defaults without affecting the database or automatic memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-startup-"));
  const databasePath = join(dir, "memory.sqlite");
  const configPath = join(dir, "settings.json");
  try {
    const first = harness(configPath);
    first.handlers["memory.database"]!({ path: databasePath });
    first.handlers["memory.auto-settings"]!({ learn: true, use: true });
    await first.cleanup?.();
    const valid = JSON.parse(readFileSync(configPath, "utf8"));
    for (const recaps of [{ enabled: "yes" }, { retentionDays: 45 }, { unknown: 1 }, "broken", null]) {
      writeFileSync(configPath, JSON.stringify({ ...valid, recaps }));
      const { handlers, hooks, cleanup } = harness(configPath);
      try {
        const status = handlers["memory.status"]!({});
        assert.equal(status.connectedPath, databasePath);
        assert.equal(status.lastError, null);
        assert.deepEqual(handlers["memory.auto-settings"]!({}), { learn: true, use: true });
        assert.deepEqual(handlers["memory.recap-settings"]!({}), defaultRecapSettings);
        const { tools } = await hooks["agent.open.before"]!({ request }, environment);
        assert.ok(tools.some((tool: { name: string }) => tool.name === "memory_auto_learn"));
        assert.ok(!tools.some((tool: { name: string }) => tool.name === "memory_recap_lookup"));
      } finally { await cleanup?.(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
