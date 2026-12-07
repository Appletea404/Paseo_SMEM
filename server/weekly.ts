import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const dayMs = 86_400_000;
const workFolders = new Set(["작업기록", "Report"]);
const otherFolders = new Set(["Data", "자료", "검증", "로그", "첨부"]);
const digest = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");

type WorkNote = { path: string; text: string; hash: string };
type ImportantSelector = (notes: readonly Readonly<WorkNote>[]) => readonly { path: string; text: string }[];
type Options = { databasePath: string; projectRoot: string; now?: Date; select?: ImportantSelector };

function weekAtReviewTime(now: Date) {
  const local = Object.fromEntries(calendar.formatToParts(now).map(({ type, value }) => [type, Number(value)]));
  const midnight = new Date(Date.UTC(local.year, local.month - 1, local.day));
  const day = midnight.getUTCDay();
  if (day === 0 || day === 6 || local.hour !== 11 || local.minute < 50 || local.minute > 55) return null;
  return new Date(midnight.getTime() - (day - 1) * dayMs).toISOString().slice(0, 10);
}

function readWorkNotes(projectRoot: string, since: number, before: number) {
  const root = realpathSync(projectRoot);
  const notes: WorkNote[] = [];
  function visit(dir: string, inWorkFolder: boolean) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!otherFolders.has(entry.name) && realpathSync(path) === path) visit(path, inWorkFolder || workFolders.has(entry.name));
      } else if (inWorkFolder && entry.isFile() && /\.md$/iu.test(entry.name) && !/^(Tasks|Project)\.md$/iu.test(entry.name)) {
        if (realpathSync(path) !== path) continue;
        const observed = statSync(path);
        if (!observed.isFile() || observed.mtimeMs < since || observed.mtimeMs >= before) continue;
        const raw = readFileSync(path);
        const after = statSync(path);
        if (observed.mtimeMs !== after.mtimeMs || observed.size !== after.size) throw new Error("A work note changed while being read.");
        const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2).toString("utf16le") : raw.toString("utf8").replace(/^\uFEFF/u, "");
        notes.push({ path: relative(root, path).split(sep).join("/"), text, hash: digest(raw) });
      }
    }
  }
  visit(root, false);
  return notes;
}

export function processWeekly({ databasePath, projectRoot, now = new Date(), select }: Options) {
  const week = weekAtReviewTime(now);
  if (!week) return { outcome: "outside_window" as const };
  if (!isAbsolute(databasePath) || !isAbsolute(projectRoot)) throw new Error("Absolute database and project paths are required.");
  if (!statSync(databasePath).isFile()) throw new Error("The existing SQLite database is unavailable.");
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    db.prepare("SELECT id FROM memories LIMIT 0").all();
    db.prepare("SELECT id FROM confirmations LIMIT 0").all();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS weekly_review_runs (
        week TEXT PRIMARY KEY, scanned_at_ms INTEGER NOT NULL, notes_read INTEGER NOT NULL,
        saved INTEGER NOT NULL, selection TEXT NOT NULL)`);
      if (db.prepare("SELECT 1 FROM weekly_review_runs WHERE week = ?").get(week)) {
        db.exec("COMMIT");
        return { outcome: "already_reviewed" as const, week };
      }
      const checkpoint = db.prepare(`SELECT MIN(scanned_at_ms) AS first, MAX(scanned_at_ms) AS latest,
        MAX(CASE WHEN selection = 'applied' THEN scanned_at_ms END) AS imported
        FROM weekly_review_runs WHERE week < ?`).get(week)!;
      const previous = select ? checkpoint.imported : checkpoint.latest;
      const firstWindow = Number(select ? checkpoint.first ?? now.getTime() : now.getTime()) - 7 * dayMs;
      const notes = readWorkNotes(projectRoot, typeof previous === "number" ? previous : firstWindow, now.getTime());
      const selected = select?.(notes.map((note) => Object.freeze({ ...note }))) ?? [];
      const selection = select ? "applied" as const : "criteria_unset" as const;
      let saved = 0;
      if (selected.length) {
        db.exec(`CREATE TABLE IF NOT EXISTS weekly_memories (
          id TEXT PRIMARY KEY, week TEXT NOT NULL, text TEXT NOT NULL, source_path TEXT NOT NULL, source_hash TEXT NOT NULL)`);
        const insert = db.prepare("INSERT INTO weekly_memories VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING");
        const byPath = new Map(notes.map((note) => [note.path, note]));
        for (const item of selected) {
          const source = byPath.get(item.path);
          if (!source) throw new Error("Selected source is not in this scan.");
          if (typeof item.text !== "string" || !item.text.trim()) throw new Error("Selected memory must not be blank.");
          const id = digest(JSON.stringify([source.path, source.hash, item.text]));
          saved += Number(insert.run(id, week, item.text, source.path, source.hash).changes);
        }
      }
      db.prepare("INSERT INTO weekly_review_runs VALUES (?, ?, ?, ?, ?)").run(week, now.getTime(), notes.length, saved, selection);
      db.exec("COMMIT");
      return { outcome: "reviewed" as const, week, notesRead: notes.length, saved, selection };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}