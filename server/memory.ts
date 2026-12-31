import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { candidateSchema, proposalSchema, type StyleOverlap } from "../shared/contracts.ts";
import { normalized, repeatKey, safeText } from "./auto-memory.ts";
import { initRecapSchema } from "./recaps.ts";
import { endingLiteral, styleGroups, styleKey } from "./style.ts";
import { sameContext, scopeId } from "./context.ts";
import type { z } from "zod";

type Proposal = z.infer<typeof proposalSchema>;
type Candidate = z.infer<typeof candidateSchema>;
type Row = Record<string, SQLOutputValue>;
type Target = { generation: string; expectedText: string; expectedSourceHash: string };
type ApprovedTarget = Target & { id: string };
type AutoScope = { kind: string; id: string };
type AutoTarget = Target & { rowid: number; hostId: string; scope: AutoScope; overlapToken?: string };

const hostText = (m: string) => `${m}.scope_kind = 'host' AND length(trim(${m}.text, char(9, 10, 13, 32))) BETWEEN 1 AND 800`;
const nativeApproved = (m: string) => `EXISTS (SELECT 1 FROM confirmations c WHERE c.id = ${m}.confirmation_id)
  AND CASE WHEN json_valid(${m}.source) THEN json_extract(${m}.source, '$.verification') = 'native-question-response'
    AND json_array_length(${m}.source, '$.evidence') > 0 ELSE 0 END`;
const settingsCreated = (m: string) => `CASE WHEN json_valid(${m}.source) THEN json_extract(${m}.source, '$.verification') = 'settings-create' ELSE 0 END`;
const startupEligible = `${hostText("m")} AND ${nativeApproved("m")}`;
const pinEligible = (m: string) => `${hostText(m)} AND (${nativeApproved(m)} OR ${settingsCreated(m)})`;
const isPinned = "EXISTS (SELECT 1 FROM startup_pins p WHERE p.memory_id = m.id)";
const startupTarget = `CASE WHEN EXISTS (SELECT 1 FROM startup_pins hp JOIN memories hm ON hm.id = hp.memory_id WHERE hm.scope_id = m.scope_id AND ${pinEligible("hm")})
  THEN ${isPinned} AND ${pinEligible("m")} ELSE ${startupEligible} END`;
const settingsEdited = "CASE WHEN json_valid(source) THEN json_extract(source, '$.verification') IS 'settings-edit' ELSE 0 END";
const editedOriginal = `CASE WHEN json_valid(source) THEN CASE WHEN json_extract(source, '$.verification') = 'settings-edit'
  AND json_extract(source, '$.format') = ? AND json_extract(source, '$.version') = ? THEN json_extract(source, '$.original') END END AS original`;
const autoRow = "rowid = ? AND host_id = ? AND scope_kind = ? AND scope_id = ?";
// Recognize styles stored as preferences by earlier versions without rewriting the database.
const styleRow = "(kind = 'style' OR (kind = 'preference' AND smem_style(text) IS NOT NULL))";
const endingRow = "(kind IN ('style','preference') AND smem_ending(text) = 1)";
// Compare and deliver the same whole instructions. A newer style wins only after confirmation.
// Exact workspace and project overrides win before search terms and limits are applied.
const activeAuto = `WITH scoped AS NOT MATERIALIZED (
    SELECT rowid, *, CASE scope_kind WHEN 'workspace' THEN 0 WHEN 'project' THEN 1 ELSE 2 END AS specificity
    FROM auto_memories WHERE host_id = ?
    AND ((scope_kind = ? AND scope_id = ?) OR (scope_kind = 'host' AND scope_id = ?) OR (scope_kind = 'workspace' AND scope_id = ?))
  ), ranked AS (
    SELECT s.rowid AS id, row_number() OVER (
      PARTITION BY g.value ORDER BY s.specificity, s.rowid DESC
    ) AS priority
    FROM scoped s, json_each(smem_groups(s.text)) g WHERE s.kind IN ('style','preference')
  ), active AS (
    SELECT * FROM scoped WHERE rowid NOT IN (SELECT id FROM ranked WHERE priority > 1)
  )`;

function autoScopes(hostId: string, local: AutoScope, workspaceId?: string) {
  return [hostId, local.kind, local.id, hostId, workspaceId ?? null];
}

function styleOverlap(db: DatabaseSync, host: string, scope: AutoScope, text: string, target: string): StyleOverlap | undefined {
  const key = styleKey(text);
  const groups = styleGroups(key);
  if (!groups.length) return;
  const rows = db.prepare(`${activeAuto} SELECT rowid, scope_kind, text, source FROM active WHERE ${styleRow}
    ORDER BY specificity, rowid DESC`).all(...autoScopes(host, scope));
  const existing: StyleOverlap["existing"] = [];
  const identities = [];
  for (const row of rows) {
    const saved = String(row.text);
    const savedKey = styleKey(saved);
    if (!savedKey || savedKey === key || !safeText(saved)) continue;
    const common = styleGroups(savedKey).filter((group) => groups.includes(group));
    if (!common.length) continue;
    existing.push({ text: saved, scope: row.scope_kind as StyleOverlap["existing"][number]["scope"], groups: common });
    identities.push([row.rowid, sourceHash(row.source)]);
  }
  if (!existing.length) return;
  // Bind a choice to the exact preview, not just a mutable suggestion ID.
  return { existing, token: sourceHash(JSON.stringify([target, host, scope.kind, scope.id, text, existing, identities])) };
}

function checkChoice(overlap: StyleOverlap | undefined, token?: string) {
  if (overlap && overlap.token !== token) return { status: "overlap" as const, overlap };
  if (!overlap && token) return { status: "conflict" as const };
}

function previousStyles(db: DatabaseSync, host: string, scope: AutoScope) {
  const hidden = db.prepare(`${activeAuto} SELECT id FROM ranked WHERE priority > 1`).all(...autoScopes(host, scope));
  return new Set(hidden.map((row) => Number(row.id)));
}

function ftsIndex(table: string, column: string) {
  const fts = `${table}_fts`;
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${fts} USING fts5(${column}, content='${table}', content_rowid='rowid', tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS ${table}_ai AFTER INSERT ON ${table} BEGIN
      INSERT INTO ${fts}(rowid, ${column}) VALUES (new.rowid, new.${column}); END;
    CREATE TRIGGER IF NOT EXISTS ${table}_ad AFTER DELETE ON ${table} BEGIN
      INSERT INTO ${fts}(${fts}, rowid, ${column}) VALUES ('delete', old.rowid, old.${column}); END;
    CREATE TRIGGER IF NOT EXISTS ${table}_au AFTER UPDATE ON ${table} BEGIN
      INSERT INTO ${fts}(${fts}, rowid, ${column}) VALUES ('delete', old.rowid, old.${column});
      INSERT INTO ${fts}(rowid, ${column}) VALUES (new.rowid, new.${column}); END;`;
}

function textFilter(column: string, fts: string, query: string, fold: boolean) {
  const words = query.split(/\s+/).filter(Boolean);
  const phrases = words.filter((word) => [...word].length >= 3).map((word) => `"${word.replaceAll('"', '""')}"`);
  const short = words.filter((word) => [...word].length < 3).map((word) => fold ? foldCase(word) : word);
  const clauses = short.map(() => fold ? `instr(smem_lower(${column}), ?) > 0` : `instr(${column}, ?) > 0`);
  if (phrases.length) clauses.unshift(`rowid IN (SELECT rowid FROM ${fts} WHERE ${fts} MATCH ?)`);
  return { sql: clauses.map((clause) => ` AND ${clause}`).join(""), params: phrases.length ? [phrases.join(" "), ...short] : short };
}

function foldCase(text: string) {
  return text.toLowerCase().replaceAll("ς", "σ");
}

function editedSource(format: string, version: number, row: Row) {
  return JSON.stringify({ format, version, verification: "settings-edit", original: typeof row.original === "string" ? row.original : String(row.source) });
}

function sourceHash(source: SQLOutputValue | undefined) {
  return createHash("sha256").update(String(source)).digest("hex");
}

function changed(row: Row, target: Target) {
  return row.text !== target.expectedText || sourceHash(row.source) !== target.expectedSourceHash;
}

function pinCount(db: DatabaseSync, hostId: string) {
  return Number(db.prepare(`SELECT count(*) AS n FROM startup_pins p JOIN memories m ON m.id = p.memory_id WHERE ${pinEligible("m")} AND m.scope_id = ?`).get(hostId)?.n);
}

export function verificationOf(source: string) {
  try {
    const parsed: unknown = JSON.parse(source);
    return parsed && typeof parsed === "object" && "verification" in parsed && typeof parsed.verification === "string" ? parsed.verification : "legacy";
  } catch { return "legacy"; }
}

const WINDOW_MS = 30 * 86_400_000;
const EXPIRE_MS = 7 * 86_400_000;
const MAX_PENDING_PER_HOST = 5;
const MAX_AGENT_SUGGESTIONS_PER_SESSION = 3;

type SuggestionCandidate = { hostId: string; local: { kind: string; id: string }; hash: string; text: string; normalizedText: string; agentId: string; turnId: string; now: number };
type SuggestionResolution = { action: "save"; generation: string; suggestionId: string; revision: number; text: string; scope: "local" | "host"; overlapToken?: string }
  | { action: "dismiss" | "mute"; generation: string; suggestionId: string; revision: number };

function sweepSuggestions(db: DatabaseSync, now: number) {
  db.prepare("UPDATE memory_suggestions SET status = 'expired', text = '', revision = revision + 1, resolved_at_ms = ? WHERE status = 'pending' AND created_at_ms <= ?").run(now, now - EXPIRE_MS);
  db.prepare("DELETE FROM repeat_occurrences WHERE seen_at_ms < ?").run(now - WINDOW_MS);
}

function isSuppressed(db: DatabaseSync, { hostId, local, hash, text, normalizedText, now }: SuggestionCandidate) {
  const key = styleKey(text);
  let previous = false;
  if (key) {
    // The saved-card cooldown must not block a fresh series of requests for a superseded style.
    const applied = db.prepare(`${activeAuto} SELECT max(rowid IN (SELECT rowid FROM active)) AS applied
      FROM scoped WHERE kind IN ('style','preference') AND smem_style(text) = ?`)
      .get(...autoScopes(hostId, local), key)?.applied;
    if (applied) return true;
    previous = applied === 0;
  } else if (db.prepare(`SELECT 1 FROM auto_memories WHERE host_id = ? AND normalized = ?
    AND ((scope_kind = ? AND scope_id = ?) OR (scope_kind = 'host' AND scope_id = ?))`).get(hostId, normalizedText, local.kind, local.id, hostId)) return true;
  // Existing dismissed and muted cards used the literal wording before style matching.
  const legacy = sourceHash(JSON.stringify([hostId, repeatKey(text)]));
  return Boolean(db.prepare(`SELECT 1 FROM memory_suggestions WHERE host_id = ? AND (hash IN (?, ?) OR resolved_hash IN (?, ?)) AND (status = 'muted'
    OR (status = 'pending' AND local_kind = ? AND local_id = ?)
    OR ((status = 'dismissed' OR (status = 'saved' AND ? = 0)) AND resolved_at_ms > ?
      AND ((local_kind = ? AND local_id = ?) OR saved_scope = 'host')))`)
    .get(hostId, hash, legacy, hash, legacy, local.kind, local.id, Number(previous), now - WINDOW_MS, local.kind, local.id));
}

function sameStyle(db: DatabaseSync, host: string, scope: { kind: string; id: string }, text: string, except?: number) {
  const key = styleKey(text);
  return key && db.prepare(`SELECT rowid, source FROM auto_memories WHERE host_id = ? AND scope_kind = ? AND scope_id = ?
    AND rowid <> ? AND kind IN ('style','preference') AND smem_style(text) = ?
    ORDER BY (normalized = ?) DESC, rowid DESC LIMIT 1`).get(host, scope.kind, scope.id, except ?? 0, key, normalized(text));
}

// The tool and the completed-turn hook may deliver the same request on either side of a later change.
function sourceTurn(source: SQLOutputValue | undefined) {
  try {
    let data = JSON.parse(String(source));
    if (data?.verification === "settings-edit") data = JSON.parse(data.original);
    const turn = data?.refs?.[0]?.turnId ?? data?.turnId;
    if (data?.agentId && turn) return JSON.stringify([data.agentId, turn]);
  } catch { /* Older memories may have plain-text sources. */ }
}

function isStyleDirective(source: SQLOutputValue | undefined) {
  if (typeof source !== "string") return false;
  try { return JSON.parse(source)?.directiveKind !== "preference"; }
  catch { return true; }
}

function insertSuggestion(db: DatabaseSync, origin: "repeat" | "agent", occurrences: number, { hostId, local, hash, text, agentId, turnId, now }: SuggestionCandidate) {
  const id = randomUUID();
  try {
    db.prepare(`INSERT INTO memory_suggestions (id, host_id, hash, origin, agent_id, turn_id, text, local_kind, local_id, occurrences, status, revision, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?)`).run(id, hostId, hash, origin, agentId, turnId, text, local.kind, local.id, occurrences, now);
  } catch (error) {
    if (error instanceof Error && "errcode" in error && error.errcode === 2067) return undefined;
    throw error;
  }
  return id;
}

function pendingCount(db: DatabaseSync, hostId: string) {
  return Number(db.prepare("SELECT count(*) AS n FROM memory_suggestions WHERE host_id = ? AND status = 'pending'").get(hostId)?.n);
}

export class MemoryService {
  private proposals = new Map<string, Proposal>();
  private db: DatabaseSync | undefined;
  private dbPath: string | undefined;
  private generation = "";
  private journalMode: string | undefined;
  private busyTimeoutMs = 3000;

  configure(path: string, onReady?: () => void) {
    if (!isAbsolute(path)) throw new Error("An absolute database path is required.");
    const db = new DatabaseSync(path);
    let journalMode: string;
    try {
      db.function("smem_lower", { deterministic: true }, (value) => typeof value === "string" ? foldCase(value) : null);
      db.function("smem_style", { deterministic: true }, (value) => typeof value === "string" ? styleKey(value) ?? null : null);
      db.function("smem_safe", { deterministic: true }, (value) => typeof value === "string" && value.trim() && safeText(value) ? 1 : 0);
      db.function("smem_groups", { deterministic: true }, (value) => {
        if (typeof value !== "string") return "[]";
        const groups = styleGroups(styleKey(value));
        return groups.length && safeText(value) ? JSON.stringify(groups) : "[]";
      });
      db.function("smem_ending", { deterministic: true }, (value) =>
        typeof value === "string" && endingLiteral(value) && safeText(value) ? 1 : 0);
      db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS confirmations (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, text TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, source TEXT NOT NULL, confirmation_id TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS auto_memories (
            host_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
            text TEXT NOT NULL, normalized TEXT NOT NULL, source TEXT NOT NULL,
            UNIQUE (host_id, scope_kind, scope_id, normalized));
          CREATE INDEX IF NOT EXISTS memories_scope_idx ON memories(scope_kind, scope_id);
          CREATE TABLE IF NOT EXISTS startup_pins (memory_id TEXT PRIMARY KEY);
          CREATE TRIGGER IF NOT EXISTS startup_pins_memory_ad AFTER DELETE ON memories BEGIN DELETE FROM startup_pins WHERE memory_id = old.id; END;
          CREATE TABLE IF NOT EXISTS repeat_occurrences (
            host_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, hash TEXT NOT NULL,
            agent_id TEXT NOT NULL, turn_id TEXT NOT NULL, seen_at_ms INTEGER NOT NULL,
            PRIMARY KEY (host_id, scope_kind, scope_id, hash, agent_id, turn_id));
          CREATE INDEX IF NOT EXISTS repeat_occurrences_seen_idx ON repeat_occurrences(seen_at_ms);
          CREATE TABLE IF NOT EXISTS memory_suggestions (
            id TEXT PRIMARY KEY, host_id TEXT NOT NULL, hash TEXT NOT NULL, resolved_hash TEXT,
            origin TEXT NOT NULL CHECK (origin IN ('repeat','agent')),
            agent_id TEXT NOT NULL, turn_id TEXT NOT NULL, text TEXT NOT NULL,
            local_kind TEXT NOT NULL CHECK (local_kind IN ('project','workspace')), local_id TEXT NOT NULL,
            occurrences INTEGER NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('pending','saved','dismissed','muted','expired')),
            revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, resolved_at_ms INTEGER,
            saved_scope TEXT CHECK (saved_scope IS NULL OR saved_scope IN ('local','host')),
            UNIQUE (agent_id, turn_id));
          CREATE UNIQUE INDEX IF NOT EXISTS memory_suggestions_pending ON memory_suggestions(host_id, local_kind, local_id, hash) WHERE status = 'pending';
          CREATE INDEX IF NOT EXISTS memory_suggestions_hash_idx ON memory_suggestions(host_id, hash, status);
          CREATE TABLE IF NOT EXISTS memory_style_reviews (
            suggestion_id TEXT NOT NULL REFERENCES memory_suggestions(id), agent_id TEXT NOT NULL, turn_id TEXT NOT NULL,
            requested_scope TEXT NOT NULL CHECK (requested_scope IN ('local','host')), source TEXT NOT NULL,
            PRIMARY KEY (suggestion_id, agent_id), UNIQUE (agent_id, turn_id));
          CREATE INDEX IF NOT EXISTS memory_suggestions_resolved_idx ON memory_suggestions(host_id, resolved_hash, status)`);
        const existing = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memories_fts', 'auto_memories_fts')").all().map((row) => row.name));
        db.exec(ftsIndex("memories", "text") + ftsIndex("auto_memories", "normalized"));
        for (const fts of ["memories_fts", "auto_memories_fts"]) if (!existing.has(fts)) db.exec(`INSERT INTO ${fts}(${fts}) VALUES ('rebuild')`);
        initRecapSchema(db);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      journalMode = String(db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode);
      if (journalMode.toLowerCase() !== "wal") throw new Error(`SQLite WAL mode could not be enabled (journal_mode=${journalMode}).`);
      onReady?.();
    } catch (error) { db.close(); throw error; }
    this.db?.close();
    this.db = db;
    this.dbPath = path;
    this.generation = randomUUID();
    this.journalMode = journalMode;
  }

  propose(context: Proposal["context"], source: Proposal["source"], candidates: Candidate[]) {
    if (new Set(candidates.map((c) => c.id)).size !== candidates.length) throw new Error("Duplicate candidate IDs.");
    for (const c of candidates) if (scopeId(context, c.scope.kind).id !== c.scope.id) throw new Error("Invalid scope.");
    const proposal = proposalSchema.parse({ id: randomUUID(), revision: 1, agentId: context.agentId, context, source, candidates });
    this.proposals.set(proposal.id, proposal);
    return proposal;
  }

  list(agentId: string) { return [...this.proposals.values()].filter((p) => p.agentId === agentId); }
  get(agentId: string, id: string, revision: number) {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.agentId !== agentId || proposal.revision !== revision) throw new Error("Proposal is unavailable or changed.");
    return proposal;
  }
  cancel(agentId: string, id: string, revision: number) {
    const p = this.proposals.get(id);
    if (!p || p.agentId !== agentId || p.revision !== revision) return false;
    return this.proposals.delete(id);
  }
  confirmed(agentId: string, id: string, revision: number, confirmationId: string, selected: Candidate[]) {
    if (!this.db) throw new Error("Database path has not been configured.");
    const payload = JSON.stringify({ agentId, id, revision, selected });
    const existing = this.db.prepare("SELECT payload FROM confirmations WHERE id = ?").get(confirmationId);
    if (existing) {
      if (existing.payload !== payload) throw new Error("Confirmation ID already used with different content.");
      return true;
    }
    return false;
  }
  confirm(agentId: string, id: string, revision: number, confirmationId: string, selected: Candidate[], context: Proposal["context"], evidence?: { candidateId: string; requestId: string; stage: string; fingerprint: string }[]) {
    if (this.confirmed(agentId, id, revision, confirmationId, selected)) return selected.length;
    const proposal = this.get(agentId, id, revision);
    if (!sameContext(proposal.context, context)) throw new Error("Agent context changed.");
    if (new Set(selected.map((c) => c.id)).size !== selected.length || selected.some((c) => !proposal.candidates.some((p) => p.id === c.id))) throw new Error("Invalid candidate selection.");
    for (const c of selected) if (scopeId(proposal.context, c.scope.kind).id !== c.scope.id) throw new Error("Invalid scope.");
    const db = this.db!;
    const payload = JSON.stringify({ agentId, id, revision, selected });
    const source = JSON.stringify(evidence ? { format: "paseo-smem-source", version: 2, verification: "native-question-response", context: proposal.context, locator: proposal.source.locator, evidence } : { format: "paseo-smem-source", version: 1, verification: "timeline-user-message", context: proposal.context, locator: proposal.source.locator });
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO confirmations VALUES (?, ?)").run(confirmationId, payload);
      const insert = db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)");
      for (const c of selected) insert.run(randomUUID(), c.text, c.scope.kind, c.scope.id, source, confirmationId);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    this.proposals.delete(id);
    return selected.length;
  }
  lookup(scopes: { kind: string; id: string }[], options: { query?: string; limit?: number } = {}) {
    const unique = [...new Map(scopes.map((scope) => [JSON.stringify([scope.kind, scope.id]), scope])).values()];
    return this.transaction("BEGIN", (db) => {
      const filter = textFilter("text", "memories_fts", options.query ?? "", true);
      const where = `(${unique.map(() => "(scope_kind = ? AND scope_id = ?)").join(" OR ")})${filter.sql}`;
      const params = [...unique.flatMap((scope) => [scope.kind, scope.id]), ...filter.params];
      const total = Number(db.prepare(`SELECT count(*) AS n FROM memories WHERE ${where}`).get(...params)?.n);
      const memories = db.prepare(`SELECT id, text, scope_kind, scope_id, source FROM memories WHERE ${where} ORDER BY rowid DESC LIMIT ?`).all(...params, options.limit ?? 20)
        .map((row) => ({ id: String(row.id), text: String(row.text), scope: { kind: String(row.scope_kind), id: String(row.scope_id) }, source: String(row.source) }));
      return { total, truncated: total > memories.length, memories };
    });
  }
  startupInstructions(hostId: string) {
    if (!this.db) return undefined;
    const pinned = this.db.prepare(`SELECT m.text FROM startup_pins p JOIN memories m ON m.id = p.memory_id WHERE ${pinEligible("m")} AND m.scope_id = ?
      ORDER BY p.rowid DESC LIMIT 5`).all(hostId);
    const rows = pinned.length ? pinned : this.db.prepare(`SELECT m.text FROM memories m WHERE ${startupEligible} AND m.scope_id = ?
      ORDER BY m.rowid DESC LIMIT 5`).all(hostId);
    return rows.map((r) => String(r.text));
  }
  learnStyle(candidate: SuggestionCandidate, scope: AutoScope, source: string) {
    if (!this.db) return { status: "unavailable" as const };
    const { hostId, text, normalizedText, now, agentId, turnId } = candidate;
    return this.transaction("BEGIN IMMEDIATE", (db) => {
      sweepSuggestions(db, now);
      const prior = db.prepare(`SELECT status FROM memory_suggestions WHERE agent_id = ? AND turn_id = ?
        UNION ALL SELECT s.status FROM memory_style_reviews r JOIN memory_suggestions s ON s.id = r.suggestion_id
        WHERE r.agent_id = ? AND r.turn_id = ?`).get(agentId, turnId, agentId, turnId);
      if (prior) return { status: prior.status === "pending" ? "pending" as const : "duplicate" as const };
      const overlap = styleOverlap(db, hostId, scope, text, turnId);
      if (!overlap) return { status: this.saveAuto(hostId, scope, "style", text, normalizedText, source) };

      const match = sameStyle(db, hostId, scope, text);
      if (match && sourceTurn(source) === sourceTurn(match.source)) return { status: "duplicate" as const };
      // Keep the original evidence and intended scope off the timeline. Only an ID goes into chat.
      const requested = scope.kind === "host" ? "host" : "local";
      const review = requested === "host" ? { ...candidate, hash: sourceHash(`host:${candidate.hash}`) } : candidate;
      // A new conversation can show the same pending decision. One resolution closes all copies.
      // The unsolicited suggestion limit must not silently block an explicit request.
      const pending = db.prepare(`SELECT id, agent_id FROM memory_suggestions WHERE host_id = ? AND local_kind = ?
        AND local_id = ? AND hash = ? AND status = 'pending'`)
        .get(hostId, candidate.local.kind, candidate.local.id, review.hash);
      if (pending?.agent_id === agentId) return { status: "pending" as const };
      const id = pending ? String(pending.id) : insertSuggestion(db, "repeat", 1, review);
      if (!id) return { status: "pending" as const };
      const linked = db.prepare(`INSERT INTO memory_style_reviews (suggestion_id, agent_id, turn_id, requested_scope, source)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (suggestion_id, agent_id) DO NOTHING`).run(id, agentId, turnId, requested, source);
      if (!linked.changes) return { status: "pending" as const };
      return { status: "suggested" as const, id, dbPath: this.dbPath };
    });
  }
  proposeDirective(candidate: SuggestionCandidate, scope: AutoScope, source: string, refined: boolean) {
    if (!this.db) return { status: "unavailable" as const };
    const { hostId, text, normalizedText, now, agentId, turnId } = candidate;
    return this.transaction("BEGIN IMMEDIATE", (db) => {
      sweepSuggestions(db, now);
      const prior = db.prepare(`SELECT status FROM memory_suggestions WHERE agent_id = ? AND turn_id = ?
        UNION ALL SELECT s.status FROM memory_style_reviews r JOIN memory_suggestions s ON s.id = r.suggestion_id
        WHERE r.agent_id = ? AND r.turn_id = ?`).get(agentId, turnId, agentId, turnId);
      if (prior) return { status: prior.status === "pending" ? "pending" as const : "duplicate" as const };
      const match = styleKey(text) && sameStyle(db, hostId, scope, text);
      if (match && !previousStyles(db, hostId, scope).has(Number(match.rowid))) return { status: "duplicate" as const };
      if (db.prepare(`SELECT 1 FROM auto_memories WHERE host_id = ? AND scope_kind = ? AND scope_id = ? AND normalized = ?`)
        .get(hostId, scope.kind, scope.id, normalizedText)) return { status: "duplicate" as const };
      const requested = scope.kind === "host" ? "host" : "local";
      const review = requested === "host" ? { ...candidate, hash: sourceHash(`host:${candidate.hash}`) } : candidate;
      const pending = db.prepare(`SELECT id, agent_id FROM memory_suggestions WHERE host_id = ? AND local_kind = ?
        AND local_id = ? AND hash = ? AND status = 'pending'`)
        .get(hostId, candidate.local.kind, candidate.local.id, review.hash);
      if (pending?.agent_id === agentId) return { status: "pending" as const };
      const id = pending ? String(pending.id) : insertSuggestion(db, refined ? "agent" : "repeat", 1, review);
      if (!id) return { status: "pending" as const };
      const linked = db.prepare(`INSERT INTO memory_style_reviews (suggestion_id, agent_id, turn_id, requested_scope, source)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (suggestion_id, agent_id) DO NOTHING`).run(id, agentId, turnId, requested, source);
      if (!linked.changes) return { status: "pending" as const };
      return { status: "suggested" as const, id, dbPath: this.dbPath };
    });
  }
  saveAuto(hostId: string, scope: AutoScope, kind: string, text: string, normalized: string, source: string): "saved" | "duplicate" | "unavailable" {
    if (!this.db) return "unavailable";
    const write = (db: DatabaseSync) => {
      const match = kind === "style" && sameStyle(db, hostId, scope, text);
      if (match) {
        if (!previousStyles(db, hostId, scope).has(Number(match.rowid))) return "duplicate" as const;
        // A confirmed settings edit is a new choice, even if it retains the original turn's evidence.
        const turn = verificationOf(source) !== "settings-edit" && sourceTurn(source);
        if (turn && turn === sourceTurn(match.source)) return "duplicate" as const;
        // A → B → A reactivates the old row without creating a second copy of A.
        db.prepare(`UPDATE auto_memories SET rowid = (SELECT MAX(rowid) + 1 FROM auto_memories),
          kind = 'style', text = ?, normalized = ?, source = ? WHERE rowid = ?`).run(text, normalized, source, match.rowid!);
        return "saved" as const;
      }
      const result = db.prepare(`INSERT INTO auto_memories (host_id, scope_kind, scope_id, kind, text, normalized, source)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (host_id, scope_kind, scope_id, normalized) DO NOTHING`)
        .run(hostId, scope.kind, scope.id, kind, text, normalized, source);
      return result.changes ? "saved" as const : "duplicate" as const;
    };
    return this.db.isTransaction ? write(this.db) : this.transaction("BEGIN IMMEDIATE", write);
  }
  startupAuto(hostId: string, local: AutoScope, workspaceId?: string) {
    const styles: string[] = [];
    const memories: { kind: string; scope: string; text: string }[] = [];
    if (!this.db) return { styles, memories };
    // Keep a separate budget for response styles. Legacy free text stays search-only.
    const rows = this.db.prepare(`${activeAuto}, eligible AS (
        SELECT rowid, text, scope_kind, kind, specificity, ${styleRow} AS style, ${endingRow} AS ending
        FROM active WHERE smem_safe(text) AND (
          (${styleRow} AND (${settingsEdited} OR smem_style(text) IS NOT NULL))
          OR (NOT ${styleRow} AND kind IN ('preference', 'procedure') AND
            CASE WHEN json_valid(source) THEN json_extract(source, '$.format') = 'paseo-smem-auto' ELSE 0 END)
        )
      ), ordered AS (
        SELECT *, row_number() OVER (PARTITION BY style ORDER BY ending DESC, specificity, rowid DESC) AS position
        FROM eligible
      ) SELECT text, kind, scope_kind, style FROM ordered WHERE position <= 5 ORDER BY position`)
      .all(...autoScopes(hostId, local, workspaceId));
    for (const row of rows) {
      if (row.style) styles.push(String(row.text));
      else memories.push({ kind: String(row.kind), scope: String(row.scope_kind), text: String(row.text) });
    }
    return { styles, memories };
  }
  lookupAuto(hostId: string, local: AutoScope, query: string, workspaceId?: string) {
    if (!this.db) return [];
    const filter = textFilter("normalized", "auto_memories_fts", normalized(query), false);
    return this.db.prepare(`${activeAuto} SELECT text, CASE WHEN ${styleRow} THEN 'style' ELSE kind END AS kind,
      scope_kind AS scope FROM active WHERE smem_safe(text)${filter.sql}
      ORDER BY specificity, rowid DESC LIMIT 5`).all(...autoScopes(hostId, local, workspaceId), ...filter.params);
  }
  status(config: { configuredPath: string | null; lastError: string | null; autoMemory: { learn: boolean; use: boolean } }) {
    const base = { ...config, connectedPath: this.dbPath ?? null, connected: Boolean(this.db), generation: this.generation || null, journalMode: this.journalMode ?? null, busyTimeoutMs: this.busyTimeoutMs };
    const db = this.db;
    if (!db) return { ...base, ftsReady: false, counts: null, weekly: null };
    const tables = new Set(db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('memories_fts', 'auto_memories_fts', 'weekly_review_runs', 'weekly_memories')`).all().map((row) => row.name));
    const count = (sql: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${sql}`).get()?.n);
    const latest = tables.has("weekly_review_runs") ? db.prepare("SELECT week, selection FROM weekly_review_runs ORDER BY week DESC LIMIT 1").get() : undefined;
    return {
      ...base,
      ftsReady: tables.has("memories_fts") && tables.has("auto_memories_fts"),
      counts: {
        approved: count("memories"), startup: count(`memories m WHERE ${startupTarget}`),
        pinned: count(`startup_pins p JOIN memories m ON m.id = p.memory_id WHERE ${pinEligible("m")}`), auto: count("auto_memories"),
      },
      weekly: {
        runs: tables.has("weekly_review_runs") ? count("weekly_review_runs") : null,
        memories: tables.has("weekly_memories") ? count("weekly_memories") : null,
        latest: latest ? { week: String(latest.week), selection: String(latest.selection) } : null,
      },
    };
  }
  search(kind: "approved" | "auto" | "style", query: string, limit = 50, scope?: { kind: string; id?: string }) {
    const styleSql = kind === "style" ? ` AND ${styleRow}` : "";
    const scopeSql = styleSql + (scope ? ` AND scope_kind = ?${scope.id === undefined ? "" : " AND scope_id = ?"}` : "");
    const scopeParams = scope ? (scope.id === undefined ? [scope.kind] : [scope.kind, scope.id]) : [];
    return this.transaction("BEGIN", (db) => {
      if (kind === "approved") {
        const filter = textFilter("text", "memories_fts", query, true);
        const params = [...scopeParams, ...filter.params];
        const total = Number(db.prepare(`SELECT count(*) AS n FROM memories m WHERE 1${scopeSql}${filter.sql}`).get(...params)?.n);
        const memories = db.prepare(`SELECT id, text, scope_kind, scope_id, source, CASE WHEN ${startupTarget} THEN 1 ELSE 0 END AS startup, ${settingsEdited} AS edited,
          ${isPinned} AS pinned, CASE WHEN ${pinEligible("m")} THEN 1 ELSE 0 END AS pinnable, ${settingsCreated("m")} AS created
          FROM memories m WHERE 1${scopeSql}${filter.sql} ORDER BY rowid DESC LIMIT ?`).all(...params, limit)
          .map((row) => ({ kind: "approved" as const, id: String(row.id), text: String(row.text), scope: { kind: String(row.scope_kind), id: String(row.scope_id) }, category: null, startup: Boolean(row.startup), edited: Boolean(row.edited), sourceHash: sourceHash(row.source), pinned: Boolean(row.pinned), pinnable: Boolean(row.pinnable), created: Boolean(row.created) }));
        return { generation: this.generation, total, truncated: total > memories.length, memories };
      }
      const filter = textFilter("normalized", "auto_memories_fts", normalized(query), false);
      const params = [...scopeParams, ...filter.params];
      const total = Number(db.prepare(`SELECT count(*) AS n FROM auto_memories WHERE 1${scopeSql}${filter.sql}`).get(...params)?.n);
      const previous = new Map<string, Set<number>>();
      const styleState = (row: Row) => {
        if (row.kind === "procedure" || !styleGroups(styleKey(String(row.text))).length || !safeText(String(row.text))) return {};
        const key = JSON.stringify([row.host_id, row.scope_kind, row.scope_id]);
        let hidden = previous.get(key);
        if (!hidden) {
          hidden = previousStyles(db, String(row.host_id), { kind: String(row.scope_kind), id: String(row.scope_id) });
          previous.set(key, hidden);
        }
        const inactive = hidden.has(Number(row.rowid));
        if (endingLiteral(String(row.text))) return { latestEnding: !inactive };
        return inactive ? { previousStyle: true as const } : {};
      };
      const memories = db.prepare(`SELECT rowid, host_id, scope_kind, scope_id, kind, text, source, ${settingsEdited} AS edited
        FROM auto_memories WHERE 1${scopeSql}${filter.sql} ORDER BY rowid DESC LIMIT ?`).all(...params, limit)
        .map((row) => ({ kind: "auto" as const, rowid: Number(row.rowid), hostId: String(row.host_id),
          scope: { kind: String(row.scope_kind), id: String(row.scope_id) }, text: String(row.text),
          category: row.kind === "preference" && styleKey(String(row.text)) ? "style" : String(row.kind),
          ...styleState(row),
          startup: false as const, edited: Boolean(row.edited), sourceHash: sourceHash(row.source) }));
      return { generation: this.generation, total, truncated: total > memories.length, memories };
    });
  }
  editApproved(target: ApprovedTarget, text: string) {
    return this.change(target.generation, (db) => {
      const row = db.prepare(`SELECT text, source, ${editedOriginal}, ${settingsCreated("m")} AS created FROM memories m WHERE id = ?`).get("paseo-smem-source", 3, target.id);
      if (!row) return { status: "not_found" as const };
      if (changed(row, target)) return { status: "conflict" as const };
      db.prepare("UPDATE memories SET text = ?, source = ? WHERE id = ?").run(text, row.created ? String(row.source) : editedSource("paseo-smem-source", 3, row), target.id);
      const unpinned = db.prepare(`DELETE FROM startup_pins WHERE memory_id = ? AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = ? AND ${pinEligible("m")})`).run(target.id, target.id);
      return Number(unpinned.changes) > 0 ? { status: "updated" as const, unpinned: true } : { status: "updated" as const };
    });
  }
  pin(target: ApprovedTarget, pinned: boolean) {
    return this.change(target.generation, (db) => {
      const row = db.prepare(`SELECT text, source, scope_id, CASE WHEN ${pinEligible("m")} THEN 1 ELSE 0 END AS eligible, ${isPinned} AS pinned FROM memories m WHERE m.id = ?`).get(target.id);
      if (!row) return { status: "not_found" as const };
      if (changed(row, target)) return { status: "conflict" as const };
      if (!pinned) {
        db.prepare("DELETE FROM startup_pins WHERE memory_id = ?").run(target.id);
        return { status: "unpinned" as const };
      }
      if (row.pinned) return { status: "pinned" as const };
      if (!row.eligible) return { status: "ineligible" as const };
      if (pinCount(db, String(row.scope_id)) >= 5) return { status: "limit_reached" as const };
      db.prepare("INSERT INTO startup_pins (memory_id) VALUES (?)").run(target.id);
      return { status: "pinned" as const };
    });
  }
  createApproved(generation: string, scope: { kind: string; id: string }, text: string, pin: boolean) {
    return this.change(generation, (db) => {
      if (pin && pinCount(db, scope.id) >= 5) return { status: "limit_reached" as const };
      const id = randomUUID();
      const source = JSON.stringify({ format: "paseo-smem-source", version: 4, verification: "settings-create" });
      db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)").run(id, text.trim(), scope.kind, scope.id, source, "");
      if (pin) db.prepare("INSERT INTO startup_pins (memory_id) VALUES (?)").run(id);
      return { status: "created" as const, id };
    });
  }
  editAuto(target: AutoTarget, text: string) {
    if (!safeText(text)) return { status: "invalid" as const, error: "The text does not meet the automatic memory safety rules." };
    const key = [target.rowid, target.hostId, target.scope.kind, target.scope.id];
    try {
      return this.change(target.generation, (db) => {
        const row = db.prepare(`SELECT kind, text, source, ${editedOriginal} FROM auto_memories WHERE ${autoRow}`).get("paseo-smem-auto", 2, ...key);
        if (!row) return { status: "not_found" as const };
        if (changed(row, target)) return { status: "conflict" as const };
        const kind = row.kind === "procedure" ? "procedure" :
          row.kind === "style" || styleKey(String(row.text)) || styleKey(text) ? "style" : "preference";
        const overlap = kind === "style" ? styleOverlap(db, target.hostId, target.scope, text, `edit:${target.rowid}`) : undefined;
        const choice = checkChoice(overlap, target.overlapToken);
        if (choice) return choice;
        if (overlap?.existing.some((entry) => entry.scope === target.scope.kind && entry.text === row.text)) {
          // Replacing the active instruction from settings keeps the same history as a chat choice.
          const status = this.saveAuto(target.hostId, target.scope, "style", text, normalized(text), editedSource("paseo-smem-auto", 2, row));
          return { status: status === "saved" ? "updated" as const : "duplicate" as const };
        }
        const promote = kind === "style" && styleGroups(styleKey(text)).length > 0 &&
          (Boolean(overlap) || previousStyles(db, target.hostId, target.scope).has(target.rowid));
        const restore = promote && row.text === text;
        if (!restore && kind === "style" && sameStyle(db, target.hostId, target.scope, text, target.rowid)) return { status: "duplicate" as const };
        const newest = promote ? "rowid = (SELECT MAX(rowid) + 1 FROM auto_memories)," : "";
        const source = restore ? String(row.source) : editedSource("paseo-smem-auto", 2, row);
        db.prepare(`UPDATE auto_memories SET ${newest} kind = ?, text = ?, normalized = ?, source = ? WHERE ${autoRow}`).run(kind, text, normalized(text), source, ...key);
        return { status: "updated" as const };
      });
    } catch (error) {
      if (error instanceof Error && "errcode" in error && error.errcode === 2067) return { status: "duplicate" as const };
      throw error;
    }
  }
  deleteApproved(target: ApprovedTarget) {
    return this.change(target.generation, (db) => {
      const row = db.prepare("SELECT text, source FROM memories WHERE id = ?").get(target.id);
      if (!row) return { status: "not_found" as const };
      if (changed(row, target)) return { status: "conflict" as const };
      db.prepare("DELETE FROM memories WHERE id = ?").run(target.id);
      return { status: "deleted" as const };
    });
  }
  deleteAuto(target: AutoTarget) {
    const key = [target.rowid, target.hostId, target.scope.kind, target.scope.id];
    return this.change(target.generation, (db) => {
      const row = db.prepare(`SELECT text, source FROM auto_memories WHERE ${autoRow}`).get(...key);
      if (!row) return { status: "not_found" as const };
      if (changed(row, target)) return { status: "conflict" as const };
      db.prepare(`DELETE FROM auto_memories WHERE ${autoRow}`).run(...key);
      return { status: "deleted" as const };
    });
  }
  recordRepeat(candidate: SuggestionCandidate, threshold: number, autoSave: boolean, scope: AutoScope = { kind: "host", id: candidate.hostId }) {
    if (!this.db) return { status: "unavailable" as const };
    // An explicitly local request must not contribute evidence for host-wide sharing.
    const request = scope.kind === "host" ? candidate : { ...candidate, hash: sourceHash(`local:${candidate.hash}`) };
    const { hostId, local, hash, agentId, turnId, now } = request;
    return this.transaction("BEGIN IMMEDIATE", (db) => {
      sweepSuggestions(db, now);
      if (isSuppressed(db, request)) return { status: "duplicate" as const };
      db.prepare("INSERT OR IGNORE INTO repeat_occurrences (host_id, scope_kind, scope_id, hash, agent_id, turn_id, seen_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(hostId, local.kind, local.id, hash, agentId, turnId, now);
      const count = Number(db.prepare("SELECT count(*) AS n FROM repeat_occurrences WHERE host_id = ? AND scope_kind = ? AND scope_id = ? AND hash = ? AND seen_at_ms >= ?")
        .get(hostId, local.kind, local.id, hash, now - WINDOW_MS)?.n);
      if (count < threshold) return { status: "recorded" as const };
      // Count evidence locally, but compare and save against the intended reuse scope.
      const source = JSON.stringify({ format: "paseo-smem-auto", version: 1, verification: "repeat", occurrences: count, agentId, turnId, savedId: randomUUID() });
      if (autoSave && !styleOverlap(db, hostId, scope, candidate.text, turnId)) {
        const status = this.saveAuto(hostId, scope, "style", candidate.text, candidate.normalizedText, source);
        db.prepare("DELETE FROM repeat_occurrences WHERE host_id = ? AND scope_kind = ? AND scope_id = ? AND hash = ?").run(hostId, local.kind, local.id, hash);
        return { status };
      }
      if (pendingCount(db, hostId) >= MAX_PENDING_PER_HOST) return { status: "limited" as const };
      const id = insertSuggestion(db, "repeat", count, request);
      if (id && scope.kind !== "host") {
        db.prepare(`INSERT INTO memory_style_reviews (suggestion_id, agent_id, turn_id, requested_scope, source)
          VALUES (?, ?, ?, 'local', ?)`).run(id, agentId, turnId, source);
      }
      return id ? { status: "suggested" as const, id, dbPath: this.dbPath } : { status: "limited" as const };
    });
  }
  createAgentSuggestion(candidate: SuggestionCandidate) {
    if (!this.db) return { status: "unavailable" as const };
    return this.transaction("BEGIN IMMEDIATE", (db) => {
      sweepSuggestions(db, candidate.now);
      if (isSuppressed(db, candidate)) return { status: "duplicate" as const };
      const perSession = Number(db.prepare(`SELECT count(*) AS n FROM memory_suggestions s WHERE s.agent_id = ? AND s.origin = 'agent'
        AND NOT EXISTS (SELECT 1 FROM memory_style_reviews r WHERE r.suggestion_id = s.id)`).get(candidate.agentId)?.n);
      if (pendingCount(db, candidate.hostId) >= MAX_PENDING_PER_HOST || perSession >= MAX_AGENT_SUGGESTIONS_PER_SESSION) return { status: "limited" as const };
      const id = insertSuggestion(db, "agent", 1, candidate);
      return id ? { status: "suggested" as const, id, dbPath: this.dbPath } : { status: "limited" as const };
    });
  }
  expireUnpublishedSuggestion(dbPath: string | undefined, id: string, agentId: string, now = Date.now()) {
    const canonical = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
    if (!this.db || !this.dbPath || !dbPath || canonical(this.dbPath) !== canonical(dbPath)) return;
    this.transaction("BEGIN IMMEDIATE", (db) => {
      const row = db.prepare("SELECT agent_id FROM memory_suggestions WHERE id = ? AND status = 'pending' AND revision = 1").get(id);
      if (!row) return;
      if (row.agent_id !== agentId) {
        db.prepare("DELETE FROM memory_style_reviews WHERE suggestion_id = ? AND agent_id = ?").run(id, agentId);
        return;
      }
      db.prepare(`UPDATE memory_suggestions SET status = 'expired', text = '', revision = revision + 1, resolved_at_ms = ?
        WHERE id = ? AND NOT EXISTS (SELECT 1 FROM memory_style_reviews WHERE suggestion_id = ? AND agent_id <> ?)`)
        .run(now, id, id, agentId);
    });
  }
  getSuggestion(suggestionId: string, now = Date.now()) {
    if (!this.db) return { generation: null, suggestion: null };
    return this.transaction("BEGIN IMMEDIATE", (db) => {
      sweepSuggestions(db, now);
      const row = db.prepare(`SELECT s.*, r.requested_scope, r.source AS directive FROM memory_suggestions s
        LEFT JOIN memory_style_reviews r ON r.suggestion_id = s.id AND r.agent_id = s.agent_id WHERE s.id = ?`).get(suggestionId);
      const requestedScope = row?.requested_scope === "local" ? "local" : "host";
      const scope = requestedScope === "host" ? { kind: "host", id: String(row?.host_id) }
        : { kind: String(row?.local_kind), id: String(row?.local_id) };
      const overlap = row?.status === "pending" ? styleOverlap(db, String(row.host_id), scope, String(row.text), suggestionId) : undefined;
      const isDirective = Boolean(row?.requested_scope) && Number(row?.occurrences) === 1;
      const styleReview = isDirective && isStyleDirective(row?.directive);
      return {
        generation: this.generation,
        suggestion: row ? {
          id: String(row.id), revision: Number(row.revision), status: String(row.status), text: String(row.text),
          origin: isDirective ? (row.origin === "agent" ? "directive-agent" : "directive") : String(row.origin),
          requestedScope,
          ...(styleReview ? { styleReview: true } : {}),
          ...(overlap ? { overlap } : {}),
          occurrences: Number(row.occurrences), localKind: String(row.local_kind), savedScope: row.saved_scope === null ? null : String(row.saved_scope),
        } : null,
      };
    });
  }
  resolveSuggestion(input: SuggestionResolution, validate: (text: string) => boolean, hashOf: (hostId: string, text: string) => string, normalizeOf: (text: string) => string, now = Date.now()) {
    const trimmed = input.action === "save" ? input.text.trim() : "";
    if (input.action === "save" && (!trimmed || trimmed.length > 240 || !validate(trimmed))) return { status: "invalid" as const };
    return this.change(input.generation, (db) => {
      const row = db.prepare(`SELECT s.*, r.source AS directive FROM memory_suggestions s
        LEFT JOIN memory_style_reviews r ON r.suggestion_id = s.id AND r.agent_id = s.agent_id WHERE s.id = ?`).get(input.suggestionId);
      if (!row) return { status: "not_found" as const };
      if (row.status !== "pending" || Number(row.revision) !== input.revision) return { status: "conflict" as const };
      if (Number(row.created_at_ms) <= now - EXPIRE_MS) {
        db.prepare("UPDATE memory_suggestions SET status = 'expired', text = '', revision = revision + 1, resolved_at_ms = ? WHERE id = ?").run(now, input.suggestionId);
        return { status: "expired" as const };
      }
      const hostId = String(row.host_id);
      const local = { kind: String(row.local_kind), id: String(row.local_id) };
      if (input.action === "dismiss") {
        db.prepare("UPDATE memory_suggestions SET status = 'dismissed', text = '', revision = revision + 1, resolved_at_ms = ? WHERE id = ?").run(now, input.suggestionId);
        db.prepare("DELETE FROM repeat_occurrences WHERE host_id = ? AND scope_kind = ? AND scope_id = ? AND hash = ?").run(hostId, local.kind, local.id, String(row.hash));
        return { status: "dismissed" as const };
      }
      if (input.action !== "save") {
        db.prepare("UPDATE memory_suggestions SET status = 'muted', text = '', revision = revision + 1, resolved_at_ms = ? WHERE id = ? OR (host_id = ? AND hash = ? AND status = 'pending')")
          .run(now, input.suggestionId, hostId, String(row.hash));
        db.prepare("DELETE FROM repeat_occurrences WHERE host_id = ? AND hash = ?").run(hostId, String(row.hash));
        return { status: "muted" as const };
      }
      const scope = input.scope === "local" ? local : { kind: "host", id: hostId };
      const review = checkChoice(styleOverlap(db, hostId, scope, trimmed, input.suggestionId), input.overlapToken);
      if (review) return review;
      const resolvedHash = hashOf(hostId, trimmed);
      const isDirective = Boolean(row.directive) && Number(row.occurrences) === 1;
      const origin = isDirective ? (row.origin === "agent" ? "directive-agent" : "directive") : String(row.origin);
      const source = JSON.stringify({ format: "paseo-smem-auto", version: 3, verification: "timeline-card",
        origin, suggestionId: row.id, agentId: row.agent_id, turnId: row.turn_id,
        ...(row.directive ? { original: row.directive } : {}) });
      const status = this.saveAuto(hostId, scope, styleKey(trimmed) ? "style" : "preference", trimmed, normalizeOf(trimmed), source);
      db.prepare("UPDATE memory_suggestions SET status = 'saved', text = ?, resolved_hash = ?, saved_scope = ?, revision = revision + 1, resolved_at_ms = ? WHERE id = ?")
        .run(trimmed, resolvedHash, input.scope, now, input.suggestionId);
      db.prepare("DELETE FROM repeat_occurrences WHERE host_id = ? AND scope_kind = ? AND scope_id = ? AND hash IN (?, ?)").run(hostId, local.kind, local.id, String(row.hash), resolvedHash);
      return { status: status === "saved" ? "saved" as const : "duplicate" as const };
    });
  }
  database() {
    return this.db ? { db: this.db, generation: this.generation } : undefined;
  }
  close() { this.db?.close(); this.db = undefined; }
  private connected() {
    if (!this.db) throw new Error("Database path has not been configured.");
    return this.db;
  }
  private change<T>(generation: string, apply: (db: DatabaseSync) => T) {
    this.connected();
    if (generation !== this.generation) return { status: "conflict" as const };
    return this.transaction("BEGIN IMMEDIATE", apply);
  }
  private transaction<T>(begin: string, apply: (db: DatabaseSync) => T) {
    const db = this.connected();
    db.exec(begin);
    try {
      const result = apply(db);
      db.exec("COMMIT");
      return result;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
}
