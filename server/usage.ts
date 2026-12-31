import type { DatabaseSync } from "node:sqlite";

const DAY_MS = 86_400_000;
const FLUSH_MS = 2_000;
const RETRY_MS = 30_000;
const MAX_PENDING = 512;
const MAX_SEEN = 2_048;
export const USED_WINDOW_MS = 90 * DAY_MS;
export const BUSY_TIMEOUT_MS = 3_000;

export type UsageCollection = "approved" | "auto" | "recap";
export type UsageContext = { hostId: string; agentId: string; turnId?: string; now: number };
// Another connection can delete an automatic memory and store the same wording again under the same key.
// The rowid and source tell the two rows apart. The other collections have unique IDs.
export type UsedRow = { key: string; rowid?: number; source?: string };
type PendingUse = UsedRow & { collection: UsageCollection; hostId: string; day: number; count: number; lastUsed: number };
type SeenUse = UsedRow & { reader: string; collection: UsageCollection };
export type KeyChange = { collection: UsageCollection; from: UsedRow; to?: UsedRow };

// The unique key of an automatic memory. Its rowid changes when an older style is used again.
export const autoKey = (row = "") => `json_array(${["host_id", "scope_kind", "scope_id", "normalized"].map((column) => row + column).join(", ")})`;

// Other programs may delete rows from this database, so triggers use only functions built into SQLite.
export function initUsageSchema(db: DatabaseSync, now: number) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_usage (
      collection TEXT NOT NULL CHECK (collection IN ('approved','auto','recap')),
      item_key TEXT NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
      last_used_at_ms INTEGER,
      first_seen_at_ms INTEGER NOT NULL,
      PRIMARY KEY (collection, item_key)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS memory_usage_days (
      collection TEXT NOT NULL CHECK (collection IN ('approved','auto')),
      host_id TEXT NOT NULL,
      day INTEGER NOT NULL,
      PRIMARY KEY (collection, host_id, day)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS memory_change_requests (
      id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('chat','cleanup')),
      kind TEXT NOT NULL CHECK (kind IN ('forget','revise','merge','contradiction','decay')),
      agent_id TEXT,
      turn_id TEXT,
      fingerprint TEXT NOT NULL,
      proposed_text TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('pending','applied','dismissed','expired')),
      revision INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      resolved_at_ms INTEGER,
      CHECK ((origin = 'chat') = (agent_id IS NOT NULL AND turn_id IS NOT NULL)),
      CHECK ((origin = 'chat') = (kind IN ('forget','revise'))),
      UNIQUE (agent_id, turn_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS memory_change_pending ON memory_change_requests(host_id, kind, fingerprint)
      WHERE status = 'pending' AND origin = 'cleanup';
    CREATE INDEX IF NOT EXISTS memory_change_status_idx ON memory_change_requests(host_id, origin, status, created_at_ms);
    CREATE TABLE IF NOT EXISTS memory_change_targets (
      request_id TEXT NOT NULL REFERENCES memory_change_requests(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      collection TEXT NOT NULL CHECK (collection IN ('approved','auto')),
      row_key TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      text_hash TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      pinned INTEGER NOT NULL CHECK (pinned IN (0,1)),
      PRIMARY KEY (request_id, position)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS memory_usage_approved_ad AFTER DELETE ON memories BEGIN
      DELETE FROM memory_usage WHERE collection = 'approved' AND item_key = old.id; END;
    CREATE TRIGGER IF NOT EXISTS memory_usage_auto_ad AFTER DELETE ON auto_memories BEGIN
      DELETE FROM memory_usage WHERE collection = 'auto' AND item_key = ${autoKey("old.")}; END;
    CREATE TRIGGER IF NOT EXISTS memory_usage_auto_au AFTER UPDATE ON auto_memories WHEN ${autoKey("old.")} <> ${autoKey("new.")} BEGIN
      DELETE FROM memory_usage WHERE collection = 'auto' AND item_key = ${autoKey("new.")};
      UPDATE memory_usage SET item_key = ${autoKey("new.")} WHERE collection = 'auto' AND item_key = ${autoKey("old.")}; END;
    CREATE TRIGGER IF NOT EXISTS memory_usage_recap_ad AFTER DELETE ON session_recaps BEGIN
      DELETE FROM memory_usage WHERE collection = 'recap' AND item_key = old.id; END;`);
  observeRows(db, now);
}

// Rows seen for the first time start their observation period now, not when they were written.
export function observeRows(db: DatabaseSync, now: number) {
  for (const [collection, key, table] of [["approved", "id", "memories"], ["auto", autoKey(), "auto_memories"], ["recap", "id", "session_recaps"]]) {
    db.prepare(`INSERT OR IGNORE INTO memory_usage (collection, item_key, first_seen_at_ms) SELECT '${collection}', ${key}, ? FROM ${table}`).run(now);
  }
}

// Both arguments are already case-folded, and the query has single spaces between words.
export function keywordScore(text: string, query: string) {
  const plain = ` ${text.replace(/\s+/g, " ")}`;
  if (plain.includes(query)) return 2;
  return query.split(" ").every((word) => plain.includes(` ${word}`)) ? 1 : 0;
}

export function recapScore(title: string, summary: string, files: string, query: string) {
  const [heading, body] = [title, summary].map((text) => text.replace(/\s+/g, " ").trim());
  let names: unknown;
  try { names = JSON.parse(files); } catch { /* Keep searching by title and summary. */ }
  const named = Array.isArray(names) && names.some((file) =>
    typeof file === "string" && (query.includes("/") ? file : file.slice(file.lastIndexOf("/") + 1)).includes(query));
  return (heading === query ? 4 : 0) + (named ? 2 : 0) + (heading!.includes(query) || body!.includes(query) ? 1 : 0);
}

// Expects a CTE named found with rowid, item_key and keyword columns. Ranking needs the start of the usage
// window before the limit. The two newest matches of each keyword level get the largest usage score,
// so frequent use alone cannot push a new memory off the end of a short list.
export function selectFound(collection: UsageCollection, ranked: boolean, recent = "rowid DESC", first = "") {
  if (!ranked) return `SELECT * FROM found ORDER BY ${first}${recent} LIMIT ?`;
  return `SELECT * FROM (
      SELECT found.*, CASE WHEN u.last_used_at_ms > ? THEN CASE WHEN u.hit_count >= 10 THEN 3 WHEN u.hit_count >= 3 THEN 2 ELSE 1 END ELSE 0 END AS used,
        row_number() OVER (PARTITION BY ${first}keyword ORDER BY ${recent}) AS newest
      FROM found LEFT JOIN memory_usage u ON u.collection = '${collection}' AND u.item_key = found.item_key
    ) ORDER BY ${first}keyword DESC, used + CASE WHEN newest <= 2 THEN 3 ELSE 0 END DESC, ${recent} LIMIT ?`;
}

const sourceRows: Record<UsageCollection, string> = {
  approved: "SELECT 1 FROM memories WHERE id = :key",
  auto: `SELECT 1 FROM auto_memories WHERE rowid = :rowid AND source = :source AND host_id = json_extract(:key, '$[0]') AND scope_kind = json_extract(:key, '$[1]')
    AND scope_id = json_extract(:key, '$[2]') AND normalized = json_extract(:key, '$[3]')`,
  recap: "SELECT 1 FROM session_recaps WHERE id = :key",
};

function dropOldest(entries: Map<string, unknown>, limit: number) {
  if (entries.size <= limit) return;
  const oldest = entries.keys().next().value;
  if (oldest !== undefined) entries.delete(oldest);
}

function isBusy(error: unknown) {
  return error instanceof Error && "errcode" in error && (Number(error.errcode) & 0xff) === 5;
}

// Counts in memory and writes later, so a lookup never waits for or fails on a write.
export class UsageRecorder {
  private db: DatabaseSync | undefined;
  private pending = new Map<string, PendingUse>();
  private seen = new Map<string, SeenUse>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private warned = false;

  // Tries once to write what the previous database is still owed.
  attach(db: DatabaseSync | undefined) {
    this.flush();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.seen.clear();
    this.warned = false;
    this.db = db;
  }

  record({ hostId, agentId, turnId, now }: UsageContext, collection: UsageCollection, rows: readonly UsedRow[]) {
    if (!this.db) return;
    const reader = JSON.stringify([agentId, turnId ?? Math.floor(now / 60_000)]);
    const day = Math.floor(now / DAY_MS);
    for (const row of rows) {
      if (!this.markSeen({ ...row, reader, collection })) continue;
      this.addPending({ ...row, collection, hostId, day, count: 1, lastUsed: now });
    }
    if (this.pending.size) this.schedule(FLUSH_MS);
  }

  // The latest use of each memory that has not been written yet.
  pendingUses(collection: UsageCollection) {
    const uses = new Map<string, number>();
    for (const use of this.pending.values()) {
      if (use.collection === collection) uses.set(use.key, Math.max(uses.get(use.key) ?? 0, use.lastUsed));
    }
    return uses;
  }

  // Mirrors the database triggers for counts that are not written yet. A deleted memory takes its counts with it,
  // and so does an earlier row that had the same key.
  moveKey({ collection, from, to }: KeyChange) {
    const take = <T extends UsedRow & { collection: UsageCollection }>(entries: Map<string, T>, { key, rowid, source }: UsedRow) =>
      [...entries].flatMap(([id, entry]) => entry.collection === collection && entry.key === key && entries.delete(id) &&
        entry.rowid === rowid && entry.source === source ? [entry] : []);
    const uses = take(this.pending, from);
    const seen = take(this.seen, from);
    if (!to) return;
    take(this.pending, to);
    take(this.seen, to);
    for (const entry of uses) this.addPending({ ...entry, ...to });
    for (const entry of seen) this.markSeen({ ...entry, ...to });
  }

  private markSeen(use: SeenUse) {
    const id = JSON.stringify([use.reader, use.collection, use.key, use.rowid, use.source]);
    if (this.seen.has(id)) return false;
    this.seen.set(id, use);
    dropOldest(this.seen, MAX_SEEN);
    return true;
  }

  private addPending(use: PendingUse) {
    const id = JSON.stringify([use.collection, use.hostId, use.day, use.key, use.rowid, use.source]);
    const known = this.pending.get(id);
    this.pending.set(id, known ? { ...use, count: known.count + use.count, lastUsed: Math.max(known.lastUsed, use.lastUsed) } : use);
    dropOldest(this.pending, MAX_PENDING);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { db } = this;
    if (!db || !this.pending.size) return;
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
      this.write(db);
      db.exec("COMMIT");
      this.pending.clear();
    } catch (error) {
      try { if (db.isTransaction) db.exec("ROLLBACK"); } catch { /* The original error matters more. */ }
      if (isBusy(error)) { this.schedule(RETRY_MS); return; }
      this.pending.clear();
      if (!this.warned) console.warn("[paseo-smem] memory usage could not be recorded");
      this.warned = true;
    } finally {
      try { db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`); } catch { /* The connection is already unusable. */ }
    }
  }

  private write(db: DatabaseSync) {
    const active = db.prepare("INSERT OR IGNORE INTO memory_usage_days (collection, host_id, day) VALUES (?, ?, ?)");
    for (const { collection, hostId, day, key, rowid = null, source = null, count, lastUsed } of this.pending.values()) {
      db.prepare(`INSERT INTO memory_usage (collection, item_key, hit_count, last_used_at_ms, first_seen_at_ms)
        SELECT '${collection}', :key, :count, :now, :now WHERE EXISTS (${sourceRows[collection]})
        ON CONFLICT (collection, item_key) DO UPDATE SET hit_count = hit_count + excluded.hit_count,
          last_used_at_ms = max(ifnull(last_used_at_ms, 0), excluded.last_used_at_ms)`).run({ key, count, now: lastUsed, ...(collection === "auto" ? { rowid, source } : {}) });
      if (collection !== "recap") active.run(collection, hostId, day);
    }
  }

  private schedule(delayMs: number) {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.flush(); }, delayMs);
    this.timer.unref();
  }
}
