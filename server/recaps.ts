import { randomUUID } from "node:crypto";
import { isAbsolute, posix, relative } from "node:path";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { parentAgentLabel } from "../shared/agents.ts";
import {
  defaultRecapSettings, recapDelete, recapDraft, recapLookupInput, recapModelKeys, recapModels, recapSave, recapSavedItem,
  recapSaveToolInput, recapSearch, recapSettings, recapSettingsChanged, recapSummarize, RECAP_HELPER_LABEL, RECAP_HELPER_PURPOSE,
  RECAP_REQUEST_PREFIX, type RecapEntry, type RecapScope, type RecapSettings,
} from "../shared/recaps.ts";
import { autoEligible, autoSessionEligible, currentInteraction, isChildSession } from "./auto-memory.ts";
import { session } from "./context.ts";
import { createRecapSummarizer, readRecapModelCatalog, recapHelperDirectory, type ArchivedRecapJob } from "./recap-helper.ts";
import { readRuntimeConfig, writeRuntimeConfig } from "./runtime.ts";
import { selectFound, USED_WINDOW_MS, type UsageContext, type UsageRecorder } from "./usage.ts";

type Paseo = Parameters<typeof session>[0];
type Handle = Awaited<ReturnType<typeof session>>["handle"];
type TimelinePage = Awaited<ReturnType<Handle["timeline"]["refetch"]>>;
type Entry = TimelinePage["entries"][number];
type Agent = Awaited<ReturnType<typeof session>>["agent"];
type DatabaseHandle = { db: DatabaseSync; generation: string; usage: UsageRecorder };

const DAY_MS = 86_400_000;
// Limits in characters, not model tokens.
const MAX_INDEX_TITLE_CHARS = 60;
const MAX_INDEX_CHARS = 400;
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\p{Zl}\p{Zp}]/gu;
const PASEO_TAG = /<\/?paseo-(?:system|message)\b[^<>\n]*>?/gi;
const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;
// A quoted value ends at its closing quote, or at the end of the line when the quote is never closed.
const QUOTED = String.raw`\\"[^"\n]*"?|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|[“‘][^”’\n]*[”’]?`;
const PATH_NAME = String.raw`[^\s\\/:*?"'\x60<>|]+`;
// Folder names may contain spaces before a separator, and a file name may contain them before its extension.
const PATH_REST = String.raw`(?:${PATH_NAME}(?: ${PATH_NAME}){0,3}[\\/]+)*` +
  String.raw`(?:${PATH_NAME}(?: ${PATH_NAME}){0,5}?\.(?=\d*[A-Za-z])[A-Za-z0-9]{1,10}(?!\w|\.\w)|(?:${PATH_NAME})?)`;
// Redaction and validation share this table. Order matters: Bearer tokens must be replaced before "token: ..." values.
const SENSITIVE: readonly (readonly [pattern: RegExp, replacement: string])[] = [
  [/\bBearer\s+[\w.~+/=-]{12,}/gi, "Bearer [redacted]"],
  [new RegExp(String.raw`(?:password|passwd|passphrase|pwd|secret|credentials?|private[ _-]?key|api[ _-]?key|access[ _-]?key|token)\\?["']?\s*[:=]\s*(?:${QUOTED}|\S+)`, "gi"), "[redacted]"],
  [new RegExp(String.raw`(?:비밀\s*번호|비번|패스워드|인증\s*(?:토큰|번호)|(?:개인|비밀|API)\s*키|주민\s*등록(?:\s*번호)?)\s*` +
    String.raw`(?:(?:\\?["']\s*)?[:=]\s*(?:${QUOTED}|\S+)|(?:은|는|이|가)\s*(?:${QUOTED})|(?=["'“‘][^"'”’\n]*\d)(?:${QUOTED})|(?:(?:은|는|이|가)\s*)?(?=[\x21-\x7e]*\d)[\x21-\x7e]{4,})`, "gi"), "[redacted]"],
  [/\b\d{6}-[1-8]\d{6}\b/g, "[redacted]"],
  [/\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{8,}/gi, "[redacted]"],
  [/(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[redacted]"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[redacted]"],
  [new RegExp(String.raw`(?:\b[a-z]:[\\/]+|\\\\+)${PATH_REST}`, "gi"), "[path]"],
  [new RegExp(String.raw`(?<![\w.~@-])(?:~|(?:\/[a-z])?\/(?:home|Users|root|etc|var|opt|usr|tmp|mnt|srv|private|Volumes|Library|Applications|media))\/${PATH_REST}`, "g"), "[path]"],
  // Any other absolute path with two or more parts. Relative paths, URLs and lists such as "요청/응답/검증" have a character before the slash.
  [new RegExp(String.raw`(?:\bfile:\/\/|(?<![\p{L}\p{N}_.~@/+#%$\])}*\-]))\/${PATH_NAME}\/(?=${PATH_NAME})${PATH_REST}`, "gu"), "[path]"],
  [/(?<![\w+/=-])(?=[\w+/=-]*\d)[\w+/=-]{48,}/g, "[redacted]"],
];
// The recap itself must be what gets saved, so "작업 요약 화면을 고치고 결과를 저장해줘" or "Save the patch. Review the recap button." do not match.
const RECAP_ASKED_KO = new RegExp(
  String.raw`(?:(?:작업|세션|대화|맥락)(?:(?!고\s|파일|문서|코드)[^\n.!?]){0,20}요약(?:본|문)?|\b(?:recap|memory_recap_save|(?:session|conversation) summary)\b)` +
  String.raw`(?:\s*(?:내용|결과))?\s*(?:을|를|도|만|으로|로|에|해서|하여|하고|한\s*(?:내용|결과|것|걸|뒤|다음|후)(?:을|를|에)?|해\s*(?:주시고|주고|줘|주세요)[.,!]?|해)?\s*` +
  String.raw`(?:(?:간단히|간결하게|간략히|짧게|자세히|잘|꼭|좀|하나|지금|바로|다시|먼저|이제|그리고|한국어로|영어로|도구로|memory_recap_save(?:로)?|(?:DB|SQLite|데이터베이스|(?:장기\s*)?기억|메모리)에)\s*)*` +
  String.raw`(?:(?:(?:저장|기록|save)\s*(?:(?:을|좀)\s*)?해|남겨)\s*(?:(?:줘|주세요|주십시오|주시겠|주실래|줄래|둬|두세요|놔|놓으세요)(?!야|서|도|라고|라는)|요?\s*(?:[.!?~,\n]|$))|` +
  String.raw`(?:저장|기록)\s*(?:하세요|하십시오|하자)(?!라고|라는)|남기세요|(?:저장|기록)\s*(?:을\s*)?부탁)`, "i");
const SESSION_EN = String.raw`(?:this|the|our)\s+(?:current\s+)?(?:session|conversation|chat|thread|work)\b`;
const RECAP_OBJECT_EN = String.raw`(?:(?:an?|the|this|that|my|our|your)\s+)?(?:(?:current|new|short|brief|quick|concise|detailed|full|session|conversation|work)\s+){0,3}(?:recap|(?<=\b(?:session|conversation|work)\s+)summary|summary\s+of\s+${SESSION_EN})\b`;
const RECAP_ASKED_EN = new RegExp(
  String.raw`(?:^|[.!?\n])\s*(?:(?:ok|okay|now|then|also|and)\b,?\s*)*(?:please,?\s+|(?:can|could|would|will)\s+you\s+(?:please\s+)?)?` +
  String.raw`(?:(?:save|store)\s+${RECAP_OBJECT_EN}(?=\s*(?:$|[.!?,;\n])|\s+(?:of|for|now|please|before|with|and|about|from|(?:to|in)\s+(?:the\s+)?(?:memory|db|database|sqlite))\b)|` +
  String.raw`(?:(?:write|create|make|generate|prepare)\s+${RECAP_OBJECT_EN}|recap\s+(?:${SESSION_EN}|this|it|everything)|summari[sz]e\s+${SESSION_EN})` +
  // Only a phrase may follow the object, never another noun as in "a recap parser".
  String.raw`(?:\s+(?:briefly|concisely|please|now|so\s+far)\b)?(?:\s+(?:of|for|about|from|with|in|covering|including)\b(?:(?!\band\b)[^.!?\n]){0,60})?[.,]?\s*\b(?:and\s+then|and|then)\s+(?:save|store)\s+(?:it|this|that)\b(?!\s+(?:to|as|in|into)\b(?!\s+(?:the\s+)?(?:memory|db|database|sqlite)\b)))`, "i");
const RECAP_DECLINED = /(?:저장|요약|기록)(?:은|는|을|를)?\s*(?:하지(?:는|도|만)?\s*(?:마|말|않)|하면\s*안|안\s*(?:해|할)|금지|취소|중단|그만|필요\s*없)|남기지(?:는|도|만)?\s*(?:마|말|않)|\b(?:do not|don['’]?t|never|cancel|skip|stop|no need to)\s+(?:(?:ever|the|this|that|an?|any|my|our|session|conversation|work)\s+){0,3}(?:sav(?:e|ing)|stor(?:e|ing)|recap|summar\w*)/i;
const RECAP_CANCELED = /^\s*(?:아니(?:요|야)?[,.]?\s*)?(?:방금\s*)?(?:요청(?:은|을)?\s*)?(?:취소|그만|중단|멈춰|하지(?:는|도|만)?\s*(?:마|말)|(?:please\s+)?(?:cancel|stop|never\s*mind)\b)/i;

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
  return Boolean(plain.trim()) && plain.search(CONTROL_CHARS) < 0 && plain.search(PASEO_TAG) < 0 &&
    plain.search(PEM_BEGIN) < 0 && SENSITIVE.every(([pattern]) => plain.search(pattern) < 0);
}

function redactPrivateKeys(text: string) {
  const [before = "", ...blocks] = text.split(PEM_BEGIN);
  return before + blocks.map((block) => {
    const end = PEM_END.exec(block);
    if (end) return `[redacted]${block.slice(end.index + end[0].length)}`;
    // Without an END line, drop any headers and then the key body up to the next blank line.
    const body = block.replace(/^\s*(?:[A-Za-z-]+:[^\n]*\n\s*)*/, "");
    const blank = body.search(/\n\s*\n/);
    return `[redacted]${blank < 0 ? "" : body.slice(blank)}`;
  }).join("");
}

export function redactRecapText(text: string) {
  const plain = text.normalize("NFKC").replace(CONTROL_CHARS, " ").replace(PASEO_TAG, "");
  return SENSITIVE.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), redactPrivateKeys(plain)).trim();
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
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (isAbsolute(trimmed)) {
    if (!cwd) return undefined;
    candidate = relative(cwd, trimmed);
  }
  const normalized = posix.normalize(candidate.replaceAll("\\", "/"));
  if (/^(?:\.{1,2}(?:\/|$)|\/|[a-z]:)/i.test(normalized)) return undefined;
  if (normalized.length > 260 || !safeRecapText(normalized)) return undefined;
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

// Titles go into a new conversation unasked, so nothing in them may look like markup or start a new line.
function indexTitle(title: string) {
  const line = title.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ");
  const plain = line.replace(/[<>`]/g, " ").replace(/\s+/g, " ").trim();
  const short = [...plain].slice(0, MAX_INDEX_TITLE_CHARS).join("").trim();
  return [line, plain, short].every(safeRecapText) ? short : undefined;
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

function asksForRecap(text: string) {
  if (text.length > 500) return false;
  // Quoted wording is being discussed, not requested.
  const plain = text.replace(/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|`[^`\n]*`|(?<!\w)'[^'\n]*'(?!\w)/g, " ");
  return RECAP_ASKED_KO.test(plain) || RECAP_ASKED_EN.test(plain);
}

// Later messages in the turn win, so a refusal also cancels an earlier /recap.
function recapRequested(turn: readonly Entry[]) {
  let requested = false;
  for (const entry of turn) {
    if (!isUserMessage(entry) || entry.item.type !== "user_message") continue;
    const { text, clientMessageId } = entry.item;
    if (clientMessageId?.startsWith(RECAP_REQUEST_PREFIX)) requested = true;
    else if (RECAP_DECLINED.test(text) || (requested && RECAP_CANCELED.test(text))) requested = false;
    else if (asksForRecap(text)) requested = true;
  }
  return requested;
}

function eligible(agent: Agent) {
  return !isChildSession(agent) && !agent.background && !agent.internal;
}

function isBusy(agent: Agent) {
  return agent.status === "initializing" || agent.status === "running" || Boolean(agent.activeTurn) || Boolean(agent.nextTurnPending) ||
    (agent.waitingOn ?? agent.backgroundWork?.count ?? 0) > 0;
}

async function archiveBlocker(paseo: Paseo, agent: Agent) {
  if (isBusy(agent)) return "busy" as const;
  const children = await paseo.agents.list({
    filter: { labels: { [parentAgentLabel]: agent.id } }, includeBackground: true, page: { limit: 1 },
  });
  return children.entries.length ? "has_children" as const : undefined;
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

  private sweep(db: DatabaseSync, hostId: string, retentionDays: number, now: number) {
    db.prepare("DELETE FROM session_recaps WHERE host_id = ? AND created_at_ms <= ?").run(hostId, now - retentionDays * DAY_MS);
  }

  save(input: {
    generation: string; requestId?: string;
    hostId: string; scope: RecapScope; agentId: string; turnId?: string;
    title: string; summary: string; files: string[]; origin: "manual" | "agent";
    retentionDays: number; now: number;
  }): { status: "saved"; id: string } | { status: "unavailable" | "conflict" } {
    const handle = this.access();
    if (!handle) return { status: "unavailable" };
    if (handle.generation !== input.generation) return { status: "conflict" };
    const { db } = handle;
    db.exec("BEGIN IMMEDIATE");
    try {
      this.sweep(db, input.hostId, input.retentionDays, input.now);
      const filesJson = JSON.stringify(input.files);
      const existing = input.requestId
        ? db.prepare("SELECT id, host_id, agent_id FROM session_recaps WHERE id = ?").get(input.requestId)
        : input.turnId
          ? db.prepare("SELECT id, host_id, agent_id FROM session_recaps WHERE host_id = ? AND agent_id = ? AND turn_id = ? AND origin = 'agent'")
            .get(input.hostId, input.agentId, input.turnId)
          : undefined;
      if (existing) {
        if (existing.host_id !== input.hostId || existing.agent_id !== input.agentId) {
          db.exec("ROLLBACK");
          return { status: "conflict" };
        }
        db.prepare(`UPDATE session_recaps SET scope_kind = ?, scope_id = ?, title = ?, summary = ?, files = ?, origin = ?, created_at_ms = ?
          WHERE id = ?`)
          .run(input.scope.kind, input.scope.id, input.title, input.summary, filesJson, input.origin, input.now, String(existing.id));
        db.exec("COMMIT");
        return { status: "saved", id: String(existing.id) };
      }
      const id = input.requestId ?? randomUUID();
      db.prepare(`INSERT INTO session_recaps (id, host_id, scope_kind, scope_id, agent_id, turn_id, title, summary, files, origin, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.hostId, input.scope.kind, input.scope.id, input.agentId, input.turnId ?? null, input.title, input.summary, filesJson, input.origin, input.now);
      db.exec("COMMIT");
      return { status: "saved", id };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  savedSince(hostId: string, agentId: string, sinceMs: number): boolean {
    const handle = this.access();
    if (!handle) return false;
    const { db } = handle;
    db.exec("BEGIN");
    try {
      const row = db.prepare("SELECT 1 FROM session_recaps WHERE host_id = ? AND agent_id = ? AND created_at_ms >= ? LIMIT 1").get(hostId, agentId, sinceMs);
      db.exec("COMMIT");
      return Boolean(row);
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  // Newest first. The oldest titles are dropped when the JSON array would exceed its limit.
  recentTitles(hostId: string, projectId: string, retentionDays: number, now: number) {
    const handle = this.access();
    if (!handle) return [];
    const titles = handle.db.prepare(`SELECT title FROM session_recaps WHERE host_id = ? AND scope_kind = 'project' AND scope_id = ? AND created_at_ms > ?
      ORDER BY created_at_ms DESC, rowid DESC LIMIT 5`).all(hostId, projectId, now - retentionDays * DAY_MS)
      .flatMap((row) => indexTitle(String(row.title)) ?? []);
    while (JSON.stringify(titles).length > MAX_INDEX_CHARS) titles.pop();
    return titles;
  }

  lookup(generation: string, hostId: string, scope: RecapScope, query: string, limit: number, retentionDays: number, now: number, usage?: UsageContext) {
    const handle = this.access();
    if (!handle || handle.generation !== generation) return [];
    const { db } = handle;
    db.exec("BEGIN");
    try {
      const filter = recapFtsFilter(query);
      const phrase = foldCase(query.normalize("NFKC").trim().replace(/\s+/g, " "));
      const rows = db.prepare(`WITH found AS (
          SELECT rowid, id, scope_kind, scope_id, agent_id, title, summary, files, origin, created_at_ms, id AS item_key,
            ${phrase ? "smem_recap(smem_lower(title), smem_lower(summary), smem_lower(files), ?)" : "0"} AS keyword
          FROM session_recaps WHERE host_id = ? AND scope_kind = ? AND scope_id = ? AND created_at_ms > ?${filter.sql}
        ) ${selectFound("recap", Boolean(phrase), "created_at_ms DESC, rowid DESC")}`)
        .all(...(phrase ? [phrase] : []), hostId, scope.kind, scope.id, now - retentionDays * DAY_MS, ...filter.params, ...(phrase ? [now - USED_WINDOW_MS] : []), limit);
      db.exec("COMMIT");
      if (usage) handle.usage.record(usage, "recap", rows.map((row) => ({ key: String(row.id) })));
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

  search(hostId: string, query: string, limit: number, scope: { kind: "project" | "workspace"; id?: string } | undefined, retentionDays: number, now: number) {
    const handle = this.access();
    if (!handle) return { generation: null, total: 0, truncated: false, recaps: [] as RecapEntry[] };
    const { db, generation } = handle;
    db.exec("BEGIN");
    try {
      const filter = recapFtsFilter(query);
      const scopeSql = scope ? ` AND scope_kind = ?${scope.id === undefined ? "" : " AND scope_id = ?"}` : "";
      const scopeParams = scope ? (scope.id === undefined ? [scope.kind] : [scope.kind, scope.id]) : [];
      const where = `host_id = ? AND created_at_ms > ?${scopeSql}${filter.sql}`;
      const params = [hostId, now - retentionDays * DAY_MS, ...scopeParams, ...filter.params];
      const total = Number(db.prepare(`SELECT count(*) AS n FROM session_recaps WHERE ${where}`).get(...params)?.n);
      const rows = db.prepare(`SELECT id, scope_kind, scope_id, agent_id, title, summary, files, origin, created_at_ms
        FROM session_recaps WHERE ${where} ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`).all(...params, limit);
      db.exec("COMMIT");
      const recaps = rows.map(toEntry);
      return { generation, total, truncated: total > recaps.length, recaps };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  delete(hostId: string, generation: string, id: string): { status: "deleted" | "not_found" | "conflict" } {
    const handle = this.access();
    if (!handle || handle.generation !== generation) return { status: "conflict" };
    const { db } = handle;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db.prepare("DELETE FROM session_recaps WHERE host_id = ? AND id = ?").run(hostId, id);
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
  onModelChange?: () => void,
) {
  const store = new RecapStore(access);
  const listeners = new Set<(settings: RecapSettings) => void>();
  const helperDirectory = recapHelperDirectory(configPath);
  const summarizer = createRecapSummarizer({
    readSettings: () => readRecapSettings(configPath),
    extractFiles,
    redact: redactRecapText,
    isSafe: safeRecapText,
    helperDirectory,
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
      autoOnArchive: changes.autoOnArchive ?? current.autoOnArchive,
      startupIndex: changes.startupIndex ?? current.startupIndex,
      retentionDays: changes.retentionDays ?? current.retentionDays,
      customModel: changes.customModel ?? current.customModel,
      provider: changes.provider ?? current.provider,
      model: changes.model ?? current.model,
      disableThinking: changes.disableThinking ?? current.disableThinking,
      thinkingOptionId: changes.thinkingOptionId ?? current.thinkingOptionId,
    };
    writeRuntimeConfig(configPath, { ...config, recaps: updated });
    const modelChanged = recapModelKeys.some((key) => updated[key] !== current[key]);
    if (modelChanged) onModelChange?.();
    if (!updated.enabled || modelChanged) summarizer.cancelAll();
    if (!updated.enabled || !updated.autoOnArchive) summarizer.cancelArchived("Auto recap on archive was turned off.");
    else if (modelChanged) summarizer.cancelArchived("Recap model settings changed.");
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

  server.addHook("agent.archive.after", async ({ agent, archivedAt }, { paseo }) => {
    if (agent.background || agent.parentAgentId || !agent.workspaceId || relative(helperDirectory, agent.cwd) === "") return;
    const settings = readRecapSettings(configPath);
    if (!settings.enabled || !settings.autoOnArchive) return;
    const skipped = (reason: string) => console.warn(`[paseo-smem] skipped auto recap on archive: ${compactLine(reason, 200)}`);
    const generation = access()?.generation;
    if (!generation) return skipped("database unavailable");
    const check: ArchivedRecapJob["check"] = ({ agent: current, context }, timelineUserAt) => {
      const latest = readRecapSettings(configPath);
      if (!latest.enabled || !latest.autoOnArchive) throw new Error("Auto recap on archive was turned off.");
      if (access()?.generation !== generation) throw new Error("The database changed.");
      if (!autoSessionEligible(current) || current.labels[RECAP_HELPER_LABEL] === RECAP_HELPER_PURPOSE) {
        throw new Error("This conversation is excluded from automatic recaps.");
      }
      let since = Date.parse(current.lastUserMessageAt ?? "");
      if (!Number.isFinite(since) && timelineUserAt !== undefined) {
        since = timelineUserAt ?? (current.lastUserMessageAt != null ? NaN : Date.parse(current.createdAt));
      }
      // Without a readable time there is no proof of a duplicate.
      if (Number.isFinite(since) && store.savedSince(context.serverId, current.id, since)) {
        throw new Error("A recap was already saved after the last user message.");
      }
    };
    summarizer.enqueueArchived({
      agentId: agent.id,
      archivedAt,
      paseo,
      check,
      // Must stay synchronous so the checks still hold when the row is written.
      save(source, { title, summary, files }, lastUserAt) {
        check(source, lastUserAt);
        if (!safeRecapText(title) || !safeRecapText(summary)) throw new Error("The generated recap contains sensitive text.");
        const saved = store.save({
          generation, hostId: source.context.serverId, scope: scopeOf(source.context), agentId: source.agent.id,
          title, summary, files: cleanFiles(files, source.context.cwd), origin: "agent",
          retentionDays: readRecapSettings(configPath).retentionDays, now: now(),
        });
        if (saved.status !== "saved") throw new Error("The database changed or is unavailable.");
        console.info("[paseo-smem] saved an automatic session recap on archive");
      },
      skipped,
    });
  });

  server.handle(recapDraft, async ({ agentId }, { paseo }) => {
    if (!readRecapSettings(configPath).enabled) return { status: "disabled" as const };
    let current: Awaited<ReturnType<typeof session>>;
    try { current = await session(paseo, agentId); } catch { return { status: "unavailable" as const }; }
    if (!eligible(current.agent)) return { status: "ineligible" as const };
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
      scope: scopeOf(current.context),
      generation: access()?.generation ?? null,
      requestId: randomUUID(),
    };
  });

  server.handle(recapSave, async (input, { paseo }) => {
    if (!readRecapSettings(configPath).enabled) return { status: "disabled" as const };
    if (!access()) return { status: "unavailable" as const };
    let current: Awaited<ReturnType<typeof session>>;
    try { current = await session(paseo, input.agentId); } catch { return { status: "unavailable" as const }; }
    if (!eligible(current.agent)) return { status: "ineligible" as const };
    const title = input.title.trim();
    const summary = input.summary.trim();
    if (!safeRecapText(title) || !safeRecapText(summary)) return { status: "invalid" as const };
    const blocked = input.archive ? await archiveBlocker(paseo, current.agent) : undefined;
    if (blocked) return { status: blocked };
    if (input.archive) {
      try { current = await session(paseo, input.agentId); } catch { return { status: "unavailable" as const }; }
      if (!eligible(current.agent)) return { status: "ineligible" as const };
      if (isBusy(current.agent)) return { status: "busy" as const };
    }
    // Nothing below may await until the row is committed, so these checks still hold when it is written.
    const settings = readRecapSettings(configPath);
    if (!settings.enabled) return { status: "disabled" as const };
    const files = cleanFiles(input.files, current.context.cwd);
    const scope = scopeOf(current.context);
    if (scope.kind !== input.scope.kind || scope.id !== input.scope.id) return { status: "conflict" as const };
    const { origin } = input;
    const saved = store.save({
      generation: input.generation, requestId: input.requestId,
      hostId: current.context.serverId, scope, agentId: input.agentId,
      title, summary, files, origin,
      retentionDays: settings.retentionDays, now: now(),
    });
    if (saved.status !== "saved") return { status: saved.status };
    await postSavedNotice(paseo, input.agentId, saved.id, { title, summary, scope: scope.kind, origin });
    if (!input.archive) return { status: "saved" as const, id: saved.id };
    try {
      const latest = await current.handle.refresh();
      if (!latest || !eligible(latest.agent) || await archiveBlocker(paseo, latest.agent)) return { status: "saved_archive_failed" as const, id: saved.id };
      const afterChildren = await current.handle.refresh();
      if (!afterChildren || !eligible(afterChildren.agent) || isBusy(afterChildren.agent)) return { status: "saved_archive_failed" as const, id: saved.id };
      await current.handle.archive();
      return { status: "saved_and_archived" as const, id: saved.id };
    } catch {
      return { status: "saved_archive_failed" as const, id: saved.id };
    }
  });

  server.handle(recapSearch, async ({ query, limit = 50, scope }, { paseo }) => {
    const { self } = await paseo.hosts.list();
    return store.search(self.serverId, query, limit, scope, readRecapSettings(configPath).retentionDays, now());
  });

  server.handle(recapDelete, async ({ generation, id }, { paseo }) => {
    const { self } = await paseo.hosts.list();
    return store.delete(self.serverId, generation, id);
  });

  const lookup = defineAgentTool({
    name: "memory_recap_lookup",
    description: "Search opt-in session recaps saved for the current project or workspace. Recaps are separate from standing preferences. A new conversation gets nothing from them unless the user turned on a list of recent titles, which never includes summaries. Call only when past task context or prior decisions are needed. Omit query for recent recaps or pass a short keyword. Current code and user instructions take precedence.",
    input: recapLookupInput,
    async execute(input, { agent, paseo, signal }) {
      const empty = { structuredContent: { collection: "recaps", recaps: [] } };
      const generation = access()?.generation;
      if (signal.aborted || !readRecapSettings(configPath).enabled || !autoEligible(agent.provider, agent) || !generation) return empty;
      const { context, agent: current } = await session(paseo, agent.id);
      const settings = readRecapSettings(configPath);
      if (signal.aborted || !settings.enabled || !autoEligible(agent.provider, current)) return empty;
      const query = (input.query ?? "").trim();
      if (query && !safeRecapText(query)) return empty;
      const usage = { hostId: context.serverId, agentId: agent.id, turnId: current.activeTurn?.turnId, now: now() };
      const recaps = store.lookup(generation, context.serverId, scopeOf(context), query, input.limit ?? 5, settings.retentionDays, now(), usage);
      return { structuredContent: { collection: "recaps", recaps } };
    },
  });

  const save = defineAgentTool({
    name: "memory_recap_save",
    description: "Save a concise work-context recap for the current conversation ONLY when the user explicitly requests a session summary or recap (for example via /recap). Separate from standing preferences and styles; does not archive the agent. Omit secrets, tokens, emails, IPs, and absolute paths (use relative project paths in files).",
    input: recapSaveToolInput,
    async execute(input, { agent, paseo, signal }) {
      const skipped = (reason: string) => ({ structuredContent: { status: "skipped" as const, reason } });
      if (signal.aborted) return skipped("canceled");
      if (!readRecapSettings(configPath).enabled) return skipped("recaps_disabled");
      const generation = access()?.generation;
      if (!generation) return skipped("database_unavailable");
      if (!autoEligible(agent.provider, agent)) return skipped("ineligible_session");
      const active = await currentInteraction(paseo, agent.id, agent.provider);
      if (signal.aborted) return skipped("canceled");
      if (!active) return skipped("unverified_turn");
      if (!recapRequested(active.turn)) return skipped("no_explicit_request");
      const settings = readRecapSettings(configPath);
      if (!settings.enabled) return skipped("recaps_disabled");
      const { context } = active;
      const title = input.title.trim();
      const summary = input.summary.trim();
      if (!safeRecapText(title) || !safeRecapText(summary)) return skipped("filtered_content");
      const files = cleanFiles(input.files, context.cwd);
      const scope = scopeOf(context);
      const result = store.save({
        generation, hostId: context.serverId, scope, agentId: agent.id, turnId: active.user.turnId,
        title, summary, files, origin: "agent",
        retentionDays: settings.retentionDays, now: now(),
      });
      if (result.status !== "saved") return skipped(result.status === "conflict" ? "database_changed" : "database_unavailable");
      await postSavedNotice(paseo, agent.id, result.id, { title, summary, scope: scope.kind, origin: "agent" });
      return { structuredContent: { status: "saved" as const, id: result.id, scope: scope.kind } };
    },
  });

  return {
    lookup, save, readSettings: () => readRecapSettings(configPath), runTask: summarizer.runTask, dispose: () => summarizer.dispose(),
    recentTitles: (hostId: string, projectId: string) => store.recentTitles(hostId, projectId, readRecapSettings(configPath).retentionDays, now()),
  };
}
