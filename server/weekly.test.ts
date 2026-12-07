import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MemoryService } from "./memory.ts";
import { processWeekly } from "./weekly.ts";

const date = (day: string, time = "11:50") => new Date(`${day}T${time}:00+09:00`);
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "paseo-smem-weekly-"));
  const databasePath = join(dir, "memory.sqlite");
  const projectRoot = join(dir, "project-notes");
  const memory = new MemoryService();
  memory.configure(databasePath);
  memory.close();
  mkdirSync(projectRoot);
  const put = (folder: string, name: string, body: string, changed = "2026-11-30") => {
    const parent = join(projectRoot, "Project A", folder);
    mkdirSync(parent, { recursive: true });
    const path = join(parent, name);
    writeFileSync(path, body);
    utimesSync(path, date(changed, "09:00"), date(changed, "09:00"));
  };
  const usingDb = <T>(run: (db: DatabaseSync) => T) => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try { return run(db); } finally { db.close(); }
  };
  return { databasePath, projectRoot, put, usingDb, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

test("Monday scan touches only recent work notes and records no contents without a selector", () => {
  const f = fixture();
  try {
    f.put("Report", "recent.md", "Private report text");
    f.put("작업기록", "recent.md", "Private worklog text");
    f.put("작업기록", "old.md", "Old text", "2026-11-01");
    f.put("", "Tasks.md", "Manually retrieved context only");
    f.put("", "Project.md", "Manually retrieved context only");
    f.put("Data", "Logs.md", "Detailed logs excluded");
    const result = processWeekly({ ...f, now: date("2026-11-30") });
    assert.deepEqual(result, { outcome: "reviewed", week: "2026-11-30", notesRead: 2, saved: 0, selection: "criteria_unset" });
    assert.equal(f.usingDb((db) => db.prepare("SELECT count(*) AS n FROM memories").get()?.n), 0);
    const run = f.usingDb((db) => db.prepare("SELECT * FROM weekly_review_runs").get());
    assert.ok(run);
    assert.doesNotMatch(JSON.stringify(run), /Private|recent\.md/);
    for (const day of ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]) {
      assert.deepEqual(processWeekly({ ...f, projectRoot: join(f.projectRoot, "not-mounted"), now: date(day) }), { outcome: "already_reviewed", week: "2026-11-30" });
    }
  } finally { f.dispose(); }
});

test("missing Monday and Tuesday leaves Wednesday eligible; no catch-up outside the weekday window", () => {
  const f = fixture();
  try {
    for (const when of [date("2026-11-29"), date("2026-11-30", "13:00"), date("2026-12-02", "11:49"), date("2026-12-05")]) {
      assert.deepEqual(processWeekly({ ...f, now: when }), { outcome: "outside_window" });
    }
    assert.throws(() => processWeekly({ ...f, projectRoot: join(f.projectRoot, "missing"), now: date("2026-12-01") }));
    const result = processWeekly({ ...f, now: date("2026-12-02") });
    assert.equal(result.outcome, "reviewed");
    assert.equal(processWeekly({ ...f, now: date("2026-12-04") }).outcome, "already_reviewed");
    assert.equal(processWeekly({ ...f, now: date("2026-12-07") }).outcome, "reviewed");
  } finally { f.dispose(); }
});

test("selected notes are saved transactionally with source and a subsequent run reads only new changes", () => {
  const f = fixture();
  try {
    f.put("Report", "review.md", "Synthetic reviewed lesson");
    assert.throws(() => processWeekly({ ...f, now: date("2026-11-30"), select: () => [{ path: "not-in-this-scan.md", text: "reject" }] }), /not in this scan/);
    const result = processWeekly({ ...f, now: date("2026-12-01"), select: (notes) => {
      assert.equal(notes.length, 1);
      assert.equal(notes[0]!.text, "Synthetic reviewed lesson");
      return [{ path: notes[0]!.path, text: "Selected lesson" }];
    } });
    assert.deepEqual(result, { outcome: "reviewed", week: "2026-11-30", notesRead: 1, saved: 1, selection: "applied" });
    const row = f.usingDb((db) => db.prepare("SELECT text, source_path, source_hash FROM weekly_memories").get());
    assert.equal(row?.text, "Selected lesson");
    assert.equal(row?.source_path, "Project A/Report/review.md");
    assert.match(String(row?.source_hash), /^[a-f0-9]{64}$/);
    f.put("작업기록", "after.md", "New since last run", "2026-12-02");
    const next = processWeekly({ ...f, now: date("2026-12-11"), select: (notes) => {
      assert.deepEqual(notes.map((n) => n.path), ["Project A/작업기록/after.md"]);
      return [];
    } });
    assert.equal(next.outcome, "reviewed");
    assert.equal(f.usingDb((db) => db.prepare("SELECT count(*) AS n FROM weekly_memories").get()?.n), 1);
  } finally { f.dispose(); }
});

test("scanning with criteria unset does not advance the import checkpoint", () => {
  const f = fixture();
  try {
    f.put("Report", "deferred.md", "Not selected during preview", "2026-11-27");
    assert.equal(processWeekly({ ...f, now: date("2026-11-30") }).outcome, "reviewed");
    assert.equal(processWeekly({ ...f, now: date("2026-12-07") }).outcome, "reviewed");
    const select = (notes: readonly { path: string }[]) => {
      assert.deepEqual(notes.map((n) => n.path), ["Project A/Report/deferred.md"]);
      return [{ path: notes[0]!.path, text: "Approved retained lesson" }];
    };
    assert.equal(processWeekly({ ...f, now: date("2026-12-08"), select }).outcome, "already_reviewed");
    assert.deepEqual(processWeekly({ ...f, now: date("2026-12-14"), select }), { outcome: "reviewed", week: "2026-12-14", notesRead: 1, saved: 1, selection: "applied" });
  } finally { f.dispose(); }
});
