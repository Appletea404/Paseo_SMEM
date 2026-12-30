import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import {
  defaultRecapSettings, recapDelete, recapDraft, recapLookupInput, recapModels, recapSave, recapSavedItem,
  recapSaveToolInput, recapSearch, recapSettings, recapSettingsChanged, recapSummarize,
  type RecapEntry, type RecapSettings,
} from "../shared/recaps.ts";
import { autoEligible, isChildSession } from "./auto-memory.ts";
import { session } from "./context.ts";
import { createRecapSummarizer, readRecapModelCatalog, recapHelperDirectory } from "./recap-helper.ts";
import { readRuntimeConfig, writeRuntimeConfig } from "./runtime.ts";

type Paseo = Parameters<typeof session>[0];
type Handle = Awaited<ReturnType<typeof session>>["handle"];
type TimelinePage = Awaited<ReturnType<Handle["timeline"]["refetch"]>>;
type Entry = TimelinePage["entries"][number];
type RecapScope = { kind: "project" | "workspace"; id: string };
type DatabaseHandle = { db: DatabaseSync; generation: string };

const DAY_MS = 86_400_000;
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\p{Zl}\p{Zp}]/u;
const SECRET_KEYWORDS = /\b(?:password|passphrase|private[ _-]?key|api[ _-]?key|secret[ _-]?key|access[ _-]?token|refresh[ _-]?token)\b\s*[:=]\s*\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const SECRET_PREFIXES = /\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{8,}\b/g;
const BEARER_TOKEN = /\bBearer\s+[\w._~+/=-]{12,}/gi;
const EMAIL_PATTERN = /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const ABS_PATH_PATTERN = /(?:[a-zA-Z]:[\\/][^\s"'`<>|]+|\\\\[^\s"'`<>|]+)/g;
const LONG_BLOB = /\b[A-Za-z0-9+/=-]{48,}\b/g;

function foldCase(text: string) {
  return text.toLowerCase().replaceAll("ς", "σ");
}

function recapFtsFilter(query: string) {
  const words = query.normalize("NFKC").trim().split(/\s+/).filter(Boolean);
  const phrases = words.filter((word) => [...word].length >= 3).map((word) => `"${word.replaceAll('"', '""')}"`);
  const short = words.filter((word) => [...word].length < 3).map(foldCase);
  const clauses = short.map(() => "instr(smem_lower(title || ' ' || summary || ' ' || files), ?) > 0");
  if (phrases.length) clauses.unshift("rowid IN (SELECT rowid FROM session_recaps_fts WHERE session_recaps_fts MATCH ?)");
  return { sql: clauses.map((clause) => ` AND ${clause}`).join(""), params: phrases.length ? [phrases.join(" "), ...short] : short };
}

export function safeRecapText(text: string) {
  const plain = text.normalize("NFKC");
  if (!plain.trim() || CONTROL_CHARS.test(plain)) return false;
  if (/<\/?paseo-(?:system|message)\b/i.test(plain)) return false;
  if (SECRET_KEYWORDS.test(plain)) return false;
  if (new RegExp(SECRET_PREFIXES.source, "i").test(plain)) return false;
  if (new RegExp(BEARER_TOKEN.source, "i").test(plain)) return false;
  if (new RegExp(EMAIL_PATTERN.source, "i").test(plain)) return false;
  if (new RegExp(IPV4_PATTERN.source).test(plain)) return false;
  if (new RegExp(ABS_PATH_PATTERN.source).test(plain)) return false;
  return true;
}

export function redactRecapText(text: string) {
  return text
    .normalize("NFKC")
    .replace(CONTROL_CHARS, " ")
    .replace(/<\/?paseo-(?:system|message)\b[^>]*>/gi, "")
    .replace(SECRET_KEYWORDS, "[redacted]")
    .replace(SECRET_PREFIXES, "[redacted]")
    .replace(BEARER_TOKEN, "Bearer [redacted]")
    .replace(EMAIL_PATTERN, "[redacted]")
    .replace(IPV4_PATTERN, "[redacted]")
    .replace(ABS_PATH_PATTERN, "[path]")
    .replace(LONG_BLOB, "[redacted]")
    .trim();
}

export function initRecapSchema(db: DatabaseSync) {
  const existing = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'session_recaps_fts'").get());
  db.exec(`CREATE TABLE IF NOT EXISTS session_recaps (
      id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('project','workspace')),
      scope_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      turn_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      files TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('manual','agent')),
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_recaps_scope_idx ON session_recaps(host_id, scope_kind, scope_id, created_at_ms DESC);
    CREATE INDEX IF NOT EXISTS session_recaps_created_idx ON session_recaps(created_at_ms);
    CREATE VIRTUAL TABLE IF NOT EXISTS session_recaps_fts USING fts5(
      title, summary, files, content='session_recaps', content_rowid='rowid', tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS session_recaps_ai AFTER INSERT ON session_recaps BEGIN
      INSERT INTO session_recaps_fts(rowid, title, summary, files) VALUES (new.rowid, new.title, new.summary, new.files); END;
    CREATE TRIGGER IF NOT EXISTS session_recaps_ad AFTER DELETE ON session_recaps BEGIN
      INSERT INTO session_recaps_fts(session_recaps_fts, rowid, title, summary, files) VALUES ('delete', old.rowid, old.title, old.summary, old.files); END;
    CREATE TRIGGER IF NOT EXISTS session_recaps_au AFTER UPDATE ON session_recaps BEGIN
      INSERT INTO session_recaps_fts(session_recaps_fts, rowid, title, summary, files) VALUES ('delete', old.rowid, old.title, old.summary, old.files);
      INSERT INTO session_recaps_fts(rowid, title, summary, files) VALUES (new.rowid, new.title, new.summary, new.files); END;`);
  if (!existing) db.exec("INSERT INTO session_recaps_fts(session_recaps_fts) VALUES ('rebuild')");
}

export function readRecapSettings(configPath: string): RecapSettings {
  return { ...defaultRecapSettings, ...(readRuntimeConfig(configPath).recaps ?? {}) };
}

function normalizeFilePath(raw: unknown, cwd: string | null) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return undefined;
  let candidate = trimmed;
  if (isAbsolute(trimmed)) {
    if (!cwd) return undefined;
    const rel = relative(cwd, trimmed);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    candidate = rel;
  }
  const normalized = candidate.split(sep).join("/").replace(/^\.\//, "");
  if (!normalized || normalized.length > 260 || !safeRecapText(normalized)) return undefined;
  return normalized;
}

function cleanFiles(files: readonly string[] | undefined, cwd: string | null) {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const file of files ?? []) {
    const clean = normalizeFilePath(file, cwd);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    list.push(clean);
    if (list.length >= 20) break;
  }
  return list;
}

function compactLine(text: string, max: number) {
  const single = redactRecapText(text).replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 1).trimEnd()}…` : single;
}

function parseFiles(value: SQLOutputValue | undefined): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
}

function toEntry(row: Record<string, SQLOutputValue>): RecapEntry {
  return {
    id: String(row.id),
    scope: { kind: String(row.scope_kind) as "project" | "workspace", id: String(row.scope_id) },
    agentId: String(row.agent_id),
    title: String(row.title),
    summary: String(row.summary),
    files: parseFiles(row.files),
    origin: String(row.origin) as "manual" | "agent",
    createdAtMs: Number(row.created_at_ms),
  };
}

function isUserMessage(entry: Entry) {
  return entry.item.type === "user_message" && !/<\/?paseo-(?:system|message)\b/i.test(entry.item.text);
}

function isSyntheticEntry({ item }: Entry) {
  return item.type === "tool_call" && (Boolean(item.agentMessage) ||
    /^(?:heartbeat|change_request_update|agent_message)$/.test(item.name) ||
    /^paseo-(?:system|agent-message|change-request):/.test(item.callId));
}

function extractFiles(entries: readonly { item: unknown }[], cwd: string | null) {
  const found: string[] = [];
  for (const entry of entries) {
    const item = entry.item as { type?: string; detail?: Record<string, unknown> } | undefined;
    if (item?.type !== "tool_call" || !item.detail) continue;
    for (const key of ["filePath", "path"]) {
      if (typeof item.detail[key] === "string") found.push(item.detail[key]);
    }
  }
  return cleanFiles(found, cwd).slice(0, 12);
}

export class RecapStore {
  private access: () => DatabaseHandle | undefined;
  constructor(access: () => DatabaseHandle | undefined) {
    this.access = access;
  }

  private sweep(db: DatabaseSync, retentionDays: number, now: number) {
    db.prepare("DELETE FROM session_recaps WHERE created_at_ms <= ?").run(now - retentionDays * DAY_MS);
  }

  save(input: {
    hostId: string; scope: RecapScope; agentId: string; turnId?: string;
    title: string; summary: string; files: string[]; origin: "manual" | "agent";
    retentionDays: number; now: number;
  }): { status: "saved"; id: string } | { status: "unavailable" } {
    const handle = this.access();
    if (!handle) return { status: "unavailable" };
    const { db } = handle;
    db.exec("BEGIN IMMEDIATE");
    try {
      this.sweep(db, input.retentionDays, input.now);
      const filesJson = JSON.stringify(input.files);
      if (input.origin === "agent" && input.turnId) {
        const existing = db.prepare("SELECT id FROM session_recaps WHERE agent_id = ? AND turn_id = ? AND origin = 'agent'")
          .get(input.agentId, input.turnId);
        if (existing) {
          db.prepare("UPDATE session_recaps SET title = ?, summary = ?, files = ?, created_at_ms = ? WHERE id = ?")
            .run(input.title, input.summary, filesJson, input.now, String(existing.id));
          db.exec("COMMIT");
          return { status: "saved", id: String(existing.id) };
        }
      }
      const id = randomUUID();
      db.prepare(`INSERT INTO session_recaps (id, host_id, scope_kind, scope_id, agent_id, turn_id, title, summary, files, origin, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.hostId, input.scope.kind, input.scope.id, input.agentId, input.turnId ?? null, input.title, input.summary, filesJson, input.origin, input.now);
      db.exec("COMMIT");
      return { status: "saved", id };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  lookup(hostId: string, scope: RecapScope, query: string, limit: number, retentionDays: number, now: number) {
    const handle = this.access();
    if (!handle) return [];
    const { db } = handle;
    db.exec("BEGIN IMMEDIATE");
    try {
      this.sweep(db, retentionDays, now);
      const filter = recapFtsFilter(query);
      const rows = db.prepare(`SELECT id, scope_kind, scope_id, agent_id, title, summary, files, origin, created_at_ms
        FROM session_recaps WHERE host_id = ? AND scope_kind = ? AND scope_id = ?${filter.sql}
        ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`)
        .all(hostId, scope.kind, scope.id, ...filter.params, limit);
      db.exec("COMMIT");
      return rows.map((row) => {
        const entry = toEntry(row);
        return {
          title: entry.title,
          summary: entry.summary,
          files: entry.files,
          scope: entry.scope.kind,
          origin: entry.origin,
          createdAt: new Date(entry.createdAtMs).toISOString(),
        };
      });
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  search(query: string, limit: number, scope: { kind: "project" | "workspace"; id?: string } | undefined, retentionDays: number, now: number) {
    const handle = this.access();
    if (!handle) return { generation: null, total: 0, truncated: false, recaps: [] as RecapEntry[] };
    const { db, generation } = handle;
    db.exec("BEGIN IMMEDIATE");
    try {
      this.sweep(db, retentionDays, now);
      const filter = recapFtsFilter(query);
      const scopeSql = scope ? ` AND scope_kind = ?${scope.id === undefined ? "" : " AND scope_id = ?"}` : "";
      const scopeParams = scope ? (scope.id === undefined ? [scope.kind] : [scope.kind, scope.id]) : [];
      const params = [...scopeParams, ...filter.params];
      const total = Number(db.prepare(`SELECT count(*) AS n FROM session_recaps WHERE 1${scopeSql}${filter.sql}`).get(...params)?.n);
      const rows = db.prepare(`SELECT id, scope_kind, scope_id, agent_id, title, summary, files, origin, created_at_ms
        FROM session_recaps WHERE 1${scopeSql}${filter.sql} ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`).all(...params, limit);
      db.exec("COMMIT");
      const recaps = rows.map(toEntry);
      return { generation, total, truncated: total > recaps.length, recaps };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  delete(generation: string, id: string): { status: "deleted" | "not_found" | "conflict" } {
    const handle = this.access();
    if (!handle || handle.generation !== generation) return { status: "conflict" };
    const { db } = handle;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db.prepare("DELETE FROM session_recaps WHERE id = ?").run(id);
      db.exec("COMMIT");
      return { status: result.changes ? "deleted" : "not_found" };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
}

export function registerRecaps(
  server: PluginServerContext,
  access: () => DatabaseHandle | undefined,
  configPath: string,
  now: () => number = Date.now,
  deleteHelper?: (agentId: string) => Promise<void>,
) {
  const store = new RecapStore(access);
  const listeners = new Set<(settings: RecapSettings) => void>();
  const summarizer = createRecapSummarizer({
    readSettings: () => readRecapSettings(configPath),
    extractFiles,
    redact: redactRecapText,
    helperDirectory: recapHelperDirectory(configPath),
    deleteHelper,
  });

  function emit(settings: RecapSettings) {
    for (const notify of listeners) notify(settings);
  }

  function scopeOf(context: Awaited<ReturnType<typeof session>>["context"]): RecapScope {
    return context.projectId ? { kind: "project", id: context.projectId } : { kind: "workspace", id: context.workspaceId };
  }

  async function postSavedNotice(paseo: Paseo, agentId: string, id: string, data: {
    title: string; summary: string; scope: "project" | "workspace"; origin: "manual" | "agent";
  }) {
    try {
      const { kind, version } = recapSavedItem;
      await paseo.agents.ref(agentId).timeline.append({ type: "plugin", id: `${kind}:${id}`, kind, version, data });
    } catch {
      console.warn("[paseo-smem] session recap saved; chat notice unavailable");
    }
  }

  server.handle(recapSettings, (changes) => {
    const config = readRuntimeConfig(configPath);
    const current = { ...defaultRecapSettings, ...(config.recaps ?? {}) };
    if (Object.keys(changes).length === 0) return current;
    const updated: RecapSettings = {
      enabled: changes.enabled ?? current.enabled,
      retentionDays: changes.retentionDays ?? current.retentionDays,
      customModel: changes.customModel ?? current.customModel,
      provider: changes.provider ?? current.provider,
      model: changes.model ?? current.model,
      disableThinking: changes.disableThinking ?? current.disableThinking,
      thinkingOptionId: changes.thinkingOptionId ?? current.thinkingOptionId,
    };
    writeRuntimeConfig(configPath, { ...config, recaps: updated });
    emit(updated);
    return updated;
  });

  server.handle(recapModels, ({ provider }, { paseo }) => readRecapModelCatalog(paseo, provider));

  server.handle(recapSummarize, (input, { paseo }) => summarizer.request(input, paseo));

  server.handle(recapSettingsChanged, (_input, { push, signal }) => {
    const send = (settings: RecapSettings) => {
      if (!signal.aborted) void push(settings).catch(() => {});
    };
    listeners.add(send);
    try { send(readRecapSettings(configPath)); } catch { send(defaultRecapSettings); }
    return () => { listeners.delete(send); };
  });

  server.handle(recapDraft, async ({ agentId }, { paseo }) => {
    if (!readRecapSettings(configPath).enabled) return { status: "disabled" as const };
    let current: Awaited<ReturnType<typeof session>>;
    try { current = await session(paseo, agentId); } catch { return { status: "unavailable" as const }; }
    if (isChildSession(current.agent) || current.agent.background || current.agent.internal) return { status: "ineligible" as const };
    const page = await current.handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 100 });
    if (page.error) return { status: "unavailable" as const };
    const entries = page.entries.filter((entry) => !isSyntheticEntry(entry));
    const userTexts = entries.filter(isUserMessage).map((entry) => entry.item.type === "user_message" ? compactLine(entry.item.text, 140) : "").filter(Boolean);
    const lastAssistant = [...entries].reverse().find((entry) => entry.item.type === "assistant_message");
    const outcome = lastAssistant?.item.type === "assistant_message" ? compactLine(lastAssistant.item.text, 420) : "";
    const files = extractFiles(entries, current.context.cwd);
    const rawTitle = current.agent.title?.trim() || userTexts[0] || "작업 요약";
    const title = compactLine(rawTitle, 120) || "작업 요약";
    const pickedRequests = userTexts.length <= 3 ? userTexts : [userTexts[0]!, ...userTexts.slice(-2)];
    const parts: string[] = [];
    if (pickedRequests.length) parts.push(`요청: ${pickedRequests.join(" / ")}`);
    if (outcome) parts.push(`결과: ${outcome}`);
    const summary = (parts.join("\n") || title).slice(0, 1200).trim();
    return {
      status: "ready" as const,
      title,
      summary,
      files,
      scopeKind: scopeOf(current.context).kind,
      dbConnected: Boolean(access()),
    };
  });

  server.handle(recapSave, async (input, { paseo }) => {
    const settings = readRecapSettings(configPath);
    if (!settings.enabled) return { status: "disabled" as const };
    if (!access()) return { status: "unavailable" as const };
    let current: Awaited<ReturnType<typeof session>>;
    try { current = await session(paseo, input.agentId); } catch { return { status: "unavailable" as const }; }
    if (isChildSession(current.agent) || current.agent.background || current.agent.internal) return { status: "ineligible" as const };
    const title = input.title.trim();
    const summary = input.summary.trim();
    if (!safeRecapText(title) || !safeRecapText(summary)) return { status: "invalid" as const };
    const files = cleanFiles(input.files, current.context.cwd);
    const scope = scopeOf(current.context);
    const origin = input.origin ?? "manual";
    const saved = store.save({
      hostId: current.context.serverId, scope, agentId: input.agentId,
      title, summary, files, origin,
      retentionDays: settings.retentionDays, now: now(),
    });
    if (saved.status !== "saved") return { status: "unavailable" as const };
    await postSavedNotice(paseo, input.agentId, saved.id, { title, summary, scope: scope.kind, origin });
    if (!input.archive) return { status: "saved" as const, id: saved.id };
    try {
      await current.handle.archive();
      return { status: "saved_and_archived" as const, id: saved.id };
    } catch {
      return { status: "saved_archive_failed" as const, id: saved.id };
    }
  });

  server.handle(recapSearch, ({ query, limit = 50, scope }) => {
    const settings = readRecapSettings(configPath);
    return store.search(query, limit, scope, settings.retentionDays, now());
  });

  server.handle(recapDelete, ({ generation, id }) => store.delete(generation, id));

  const lookup = defineAgentTool({
    name: "memory_recap_lookup",
    description: "Search opt-in session recaps saved for the current project or workspace. Recaps are separate from standing preferences and are never injected automatically. Call only when past task context or prior decisions are needed. Omit query for recent recaps or pass a short keyword. Current code and user instructions take precedence.",
    input: recapLookupInput,
    async execute(input, { agent, paseo, signal }) {
      const empty = { structuredContent: { collection: "recaps", recaps: [] } };
      const settings = readRecapSettings(configPath);
      if (signal.aborted || !settings.enabled || !autoEligible(agent.provider, agent) || !access()) return empty;
      const { context, agent: current } = await session(paseo, agent.id);
      if (signal.aborted || !autoEligible(agent.provider, current)) return empty;
      const query = (input.query ?? "").trim();
      if (query && !safeRecapText(query)) return empty;
      const recaps = store.lookup(context.serverId, scopeOf(context), query, input.limit ?? 5, settings.retentionDays, now());
      return { structuredContent: { collection: "recaps", recaps } };
    },
  });

  const save = defineAgentTool({
    name: "memory_recap_save",
    description: "Save a concise work-context recap for the current conversation ONLY when the user explicitly requests a session summary or recap (for example via /recap). Separate from standing preferences and styles; does not archive the agent. Omit secrets, tokens, emails, IPs, and absolute paths (use relative project paths in files).",
    input: recapSaveToolInput,
    async execute(input, { agent, paseo, signal }) {
      const skipped = (reason: string) => ({ structuredContent: { status: "skipped" as const, reason } });
      const settings = readRecapSettings(configPath);
      if (signal.aborted) return skipped("canceled");
      if (!settings.enabled) return skipped("recaps_disabled");
      if (!access()) return skipped("database_unavailable");
      if (!autoEligible(agent.provider, agent)) return skipped("ineligible_session");
      const { context, handle, agent: current } = await session(paseo, agent.id);
      if (signal.aborted || !autoEligible(agent.provider, current)) return skipped("ineligible_session");
      const turnId = handle.current()?.activeTurn?.turnId;
      if (!turnId) return skipped("unverified_turn");
      let page = await handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 48 });
      if (page.entries.length === 48 && !page.entries.some((entry) => entry.item.type === "user_message" && entry.turnId === turnId)) {
        page = await handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 1, wholeTurns: true });
      }
      if (page.error || page.gap || page.reset || page.staleCursor) return skipped("unverified_turn");
      const turnEntries = page.entries.filter((entry) => entry.turnId === turnId);
      if (turnEntries.some(isSyntheticEntry)) return skipped("unverified_turn");
      const lastUser = page.entries.filter((entry) => entry.item.type === "user_message").at(-1);
      if (!lastUser || lastUser.turnId !== turnId || !isUserMessage(lastUser)) return skipped("unverified_turn");
      const title = input.title.trim();
      const summary = input.summary.trim();
      if (!safeRecapText(title) || !safeRecapText(summary)) return skipped("filtered_content");
      const files = cleanFiles(input.files, context.cwd);
      const scope = scopeOf(context);
      const result = store.save({
        hostId: context.serverId, scope, agentId: agent.id, turnId,
        title, summary, files, origin: "agent",
        retentionDays: settings.retentionDays, now: now(),
      });
      if (result.status !== "saved") return skipped("database_unavailable");
      await postSavedNotice(paseo, agent.id, result.id, { title, summary, scope: scope.kind, origin: "agent" });
      return { structuredContent: { status: "saved" as const, id: result.id, scope: scope.kind } };
    },
  });

  return { lookup, save, readSettings: () => readRecapSettings(configPath) };
}
