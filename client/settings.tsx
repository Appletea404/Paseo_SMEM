import type { PaseoApi } from "@getpaseo/client";
import { usePaseo, useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { z } from "zod";
import { memoryCreate, memoryDelete, memoryEdit, memoryPin, memorySearch, memoryStatus } from "../shared/contracts.ts";
import { DatabaseSettings, type Language } from "./memory.tsx";

type Theme = PluginSurfaceProps["theme"];
type Status = z.output<typeof memoryStatus.output>;
type SearchResult = z.output<typeof memorySearch.output>;
type Managed = SearchResult["memories"][number];
type Kind = Managed["kind"];
type ScopeKind = "host" | "project" | "workspace";
type ScopeFilter = { kind: ScopeKind; id?: string } | undefined;
type Target = { id: string; name: string };
type Directory = { hosts: Target[]; projects: Target[]; workspaces: Target[] };
type Outcome = z.output<typeof memoryEdit.output>["status"] | z.output<typeof memoryDelete.output>["status"] | z.output<typeof memoryPin.output>["status"]
  | z.output<typeof memoryCreate.output>["status"] | "updatedUnpinned";
type Notice = { kind: "outcome"; status: Outcome } | { kind: "error"; detail: string };
type Action = { type: "edit"; text: string } | { type: "delete" } | { type: "pin"; pinned: boolean };

const guideKeys = ["storage", "search", "concurrency", "startup", "pins", "create", "auto", "lookup", "child", "edit", "delete", "scope"] as const;
const scopeKinds: ScopeKind[] = ["host", "project", "workspace"];

const ko = {
  sections: { status: "현재 동작 상태", database: "DB 및 자동 메모리 설정", guide: "smem 동작 방식", create: "기억 직접 추가", manage: "기억 검색·편집·삭제" },
  status: {
    connection: "연결 상태", connected: "연결됨", failed: "재연결 오류", unset: "미설정", error: "오류",
    configuredPath: "설정 경로", connectedPath: "연결 경로", none: "없음", journal: "저널 모드", notWal: "WAL 아님",
    fts: "FTS5 검색 색인", ready: "준비됨", approved: "승인 기억", startup: "시작 지침 주입 대상", pinned: "시작 지침 고정", auto: "자동 기억",
    weeklyRuns: "주간 스캔", weeklyMemories: "주간 기억", weeklyLatest: "최근 주간 스캔", notCreated: "미생성",
    autoLearn: "자동 학습", autoUse: "자동 재사용", on: "켜짐", off: "꺼짐",
    count: (count: number) => `${count}건`,
    startupCount: (count: number) => `${count}건 (호스트별 최대 5건 주입)`,
    pinRule: "고정이 0건이면 기존 최신 5건 자동 선택이 재개됩니다. 고정이 있는 호스트는 고정된 기억만 주입합니다.",
    loading: "상태를 불러오는 중입니다.",
    loadFailed: (detail: string) => `상태를 불러오지 못했습니다: ${detail}`,
  },
  selections: { applied: "선택 적용", criteria_unset: "선택 기준 미설정" },
  scopes: { host: "호스트", project: "프로젝트", workspace: "워크스페이스" },
  categories: { preference: "선호", procedure: "절차" },
  badges: { startup: "시작 지침 대상", pinned: "시작 지침 고정", created: "직접 추가", edited: "편집됨 · 시작 지침 제외", manual: "수동 편집됨" },
  buttons: {
    refresh: "새로고침", approved: "승인 기억", auto: "자동 기억", search: "검색", save: "저장", cancel: "취소", confirmDelete: "삭제 확인",
    edit: "수정", remove: "삭제", pin: "고정", unpin: "고정 해제", add: "추가", all: "전체",
  },
  filter: "범위 필터",
  createForm: {
    scope: "범위", target: "대상", noTargets: "선택할 대상이 없습니다.", placeholder: "기억 내용 (800자 이하)",
    length: (count: number) => `${count}/800자`,
    pin: (on: boolean) => `시작 지침에 고정(Pin) ${on ? "켜짐" : "꺼짐"}`,
    disabled: "DB가 연결되어 있어야 추가할 수 있습니다.",
  },
  searchPlaceholder: "검색어 (공백으로 나눈 단어를 모두 포함)",
  listLoading: "목록을 불러오는 중입니다.",
  listFailed: (detail: string) => `목록을 불러오지 못했습니다: ${detail}`,
  summary: (total: number, shown: number, truncated: boolean) => `일치 ${total}건${truncated ? ` 중 최신 ${shown}건만 표시합니다. 검색어로 범위를 좁혀 주세요.` : ""}`,
  error: (detail: string) => `오류: ${detail}`,
  outcomes: {
    updated: "수정했습니다.",
    updatedUnpinned: "수정했습니다. 고정 조건을 벗어나 시작 지침 고정이 해제되었습니다.",
    deleted: "삭제했습니다.",
    created: "기억을 추가했습니다.",
    pinned: "시작 지침에 고정했습니다.",
    unpinned: "고정을 해제했습니다.",
    conflict: "목록을 불러온 뒤 기억이 바뀌었거나 DB가 교체되었습니다. 목록을 새로 불러왔으니 다시 확인해 주세요.",
    not_found: "대상 기억을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.",
    duplicate: "같은 범위에 같은 내용의 자동 기억이 이미 있습니다.",
    invalid: "자동 기억 안전 조건(safeText)을 통과하지 못했습니다. 320자 이하 한 줄로, 경로·URL·이메일·비밀 정보·일회성 표현 없이 입력해 주세요.",
    limit_reached: "이 호스트의 시작 지침 고정이 이미 5건입니다. 다른 고정을 해제한 뒤 다시 시도해 주세요.",
    ineligible: "이 기억은 고정할 수 없습니다. 네이티브 질문으로 승인되었거나 직접 추가한 800자 이하 호스트 범위 기억만 고정할 수 있습니다.",
    missing_target: "선택한 호스트·프로젝트·워크스페이스를 찾을 수 없습니다.",
  },
  guide: {
    storage: "저장: 승인 기억과 자동 기억은 지정한 SQLite DB 파일에 기억마다 한 행(memories, auto_memories)으로 저장됩니다. 승인 기록은 confirmations에, 시작 지침 고정은 startup_pins에 따로 남습니다.",
    search: "검색: 검색어를 공백으로 나눈 단어가 모두 들어 있는 기억만 찾습니다(AND). 3자 이상 단어는 FTS5 trigram 색인으로, 2자 이하 단어는 부분 문자열 비교로 찾습니다. 자동 기억은 NFKC·소문자·공백 정규화 후 비교합니다. 범위 필터는 건수 계산과 50건 상한 적용 전에 적용됩니다.",
    concurrency: "동시성: DB는 WAL 모드로 열리며(-wal, -shm 파일 생성) 다른 연결이 잠그고 있으면 busy_timeout 3000ms까지 기다립니다.",
    startup: "시작 지침: 새 최상위 대화형 세션이 만들어질 때 같은 호스트에 고정된 기억을 최근 고정 순으로 최대 5건 넣습니다. 고정이 0건이면 네이티브 질문으로 승인된 호스트 범위 기억 중 최신 5건을 자동 선택합니다. 이 내용은 권한을 부여하지 않으며 현재 사용자·프로젝트 지침이 우선합니다.",
    pins: "고정: 네이티브 질문으로 승인된 기억과 이 화면에서 직접 추가한 기억 중 800자 이하 호스트 범위 기억만 호스트별 최대 5건까지 고정할 수 있습니다. 고정 조건을 벗어나도록 편집하거나 삭제하면 고정이 해제됩니다.",
    create: "직접 추가: 호스트·프로젝트·워크스페이스 범위를 골라 800자 이하 기억을 추가합니다. 출처는 settings-create로 기록되고 승인 기록(confirmations)은 만들지 않습니다. 호스트 범위만 추가와 동시에 고정할 수 있습니다.",
    auto: "자동 학습·재사용: Claude Code, Codex, OMP, Antigravity의 최상위 대화형 세션에서만 동작합니다. 백그라운드·내부·하위·예약 세션과 smem-auto=off 레이블 세션은 제외됩니다. 자동 학습은 '앞으로', 'For future work,' 같은 명시적인 지속 지시와 같은 턴에서 테스트 성공이 확인된 절차만 저장합니다. 자동 재사용은 현재 프로젝트(없으면 워크스페이스)와 같은 호스트의 공통 기억에서 최대 5건을 찾습니다.",
    lookup: "memory_lookup: 에이전트가 프로젝트·호스트·현재 워크스페이스 범위를 지정해 승인 기억을 조회합니다. 검색어(모든 단어 포함)와 상한(기본 20건, 최대 50건)을 쓸 수 있고, 결과에는 전체 건수·잘림 여부와 출처 원문 대신 verification 종류만 담깁니다.",
    child: "하위 세션: 상위 에이전트가 있는 세션에는 시작 지침을 넣지 않고 memory_propose를 제공하지 않으며 memory_lookup만 제공합니다.",
    edit: "편집: 승인 기억을 편집하면 출처가 settings-edit로 바뀌어 시작 지침 대상에서 빠지고, memory_lookup으로는 계속 조회됩니다. 직접 추가한 기억은 편집해도 settings-create 출처가 유지됩니다. 자동 기억 편집은 자동 학습과 같은 안전 조건(safeText)을 통과해야 하며 출처가 settings-edit로 구분됩니다. 원래 출처는 original에 보존됩니다.",
    delete: "삭제: 선택한 기억 행만 삭제하고 confirmations 기록은 보존하므로 같은 승인이 다시 처리되어도 기억이 되살아나지 않습니다. 이미 실행 중인 세션에 전달된 시작 지침이나 조회 결과는 즉시 회수되지 않습니다. 삭제한 자동 기억은 같은 지시가 다시 나오면 다시 학습될 수 있습니다.",
    scope: "편집·삭제·직접 추가·고정은 이 설정 화면에서만 할 수 있으며 AI 도구에는 제공되지 않습니다.",
  },
};

const en: typeof ko = {
  sections: { status: "Current status", database: "Database and automatic memory", guide: "How smem works", create: "Add a memory", manage: "Search, edit and delete memories" },
  status: {
    connection: "Connection", connected: "Connected", failed: "Reopen error", unset: "Not configured", error: "Error",
    configuredPath: "Configured path", connectedPath: "Connected path", none: "None", journal: "Journal mode", notWal: "not WAL",
    fts: "FTS5 search index", ready: "Ready", approved: "Approved memories", startup: "Startup instruction candidates", pinned: "Pinned startup memories", auto: "Automatic memories",
    weeklyRuns: "Weekly scans", weeklyMemories: "Weekly memories", weeklyLatest: "Latest weekly scan", notCreated: "Not created",
    autoLearn: "Automatic learning", autoUse: "Automatic reuse", on: "On", off: "Off",
    count: (count: number) => `${count}`,
    startupCount: (count: number) => `${count} (up to 5 per host are injected)`,
    pinRule: "With no pins, automatic selection of the 5 most recent entries resumes. A host with pins injects only its pinned memories.",
    loading: "Loading status.",
    loadFailed: (detail: string) => `Status could not be loaded: ${detail}`,
  },
  selections: { applied: "Selection applied", criteria_unset: "Criteria unset" },
  scopes: { host: "Host", project: "Project", workspace: "Workspace" },
  categories: { preference: "Preference", procedure: "Procedure" },
  badges: { startup: "Startup instruction candidate", pinned: "Pinned to startup", created: "Added here", edited: "Edited · excluded from startup", manual: "Manually edited" },
  buttons: {
    refresh: "Refresh", approved: "Approved memories", auto: "Automatic memories", search: "Search", save: "Save", cancel: "Cancel", confirmDelete: "Confirm delete",
    edit: "Edit", remove: "Delete", pin: "Pin", unpin: "Unpin", add: "Add", all: "All",
  },
  filter: "Scope filter",
  createForm: {
    scope: "Scope", target: "Target", noTargets: "No targets are available.", placeholder: "Memory text (up to 800 characters)",
    length: (count: number) => `${count}/800 characters`,
    pin: (on: boolean) => `Pin to startup instructions ${on ? "on" : "off"}`,
    disabled: "Connect a database to add memories.",
  },
  searchPlaceholder: "Search words (all whitespace-separated words must match)",
  listLoading: "Loading the list.",
  listFailed: (detail: string) => `The list could not be loaded: ${detail}`,
  summary: (total: number, shown: number, truncated: boolean) => `${total} matches${truncated ? `; showing only the ${shown} most recent. Narrow the search to see others.` : ""}`,
  error: (detail: string) => `Error: ${detail}`,
  outcomes: {
    updated: "Updated.",
    updatedUnpinned: "Updated. It no longer qualifies for pinning, so it was unpinned from startup instructions.",
    deleted: "Deleted.",
    created: "Memory added.",
    pinned: "Pinned to startup instructions.",
    unpinned: "Unpinned.",
    conflict: "The memory changed or the DB was replaced after the list was loaded. The list has been reloaded; please check it again.",
    not_found: "The memory could not be found. It may already have been deleted.",
    duplicate: "An automatic memory with the same content already exists in the same scope.",
    invalid: "The text did not pass the automatic memory safety check (safeText). Enter a single line of up to 320 characters without paths, URLs, email addresses, secrets or one-off wording.",
    limit_reached: "This host already has 5 pinned startup memories. Unpin one and try again.",
    ineligible: "This memory cannot be pinned. Only host memories of up to 800 characters that were approved through native questions or added here can be pinned.",
    missing_target: "The selected host, project or workspace could not be found.",
  },
  guide: {
    storage: "Storage: approved and automatic memories are stored one row per memory (memories, auto_memories) in the configured SQLite DB file. Approval records are kept in confirmations and startup pins in startup_pins.",
    search: "Search: only memories containing every whitespace-separated word are found (AND). Words of three or more characters use the FTS5 trigram index; shorter words use substring matching. Automatic memories are compared after NFKC, lowercase and whitespace normalization. The scope filter applies before counting and the 50-entry limit.",
    concurrency: "Concurrency: the DB opens in WAL mode (creating -wal and -shm files) and waits up to busy_timeout 3000 ms while another connection holds a lock.",
    startup: "Startup instructions: when a new top-level interactive session is created, up to 5 memories pinned for the same host are added, most recently pinned first. With no pins, the 5 most recent host memories approved through native questions are selected automatically. They grant no permissions, and current user and project instructions take precedence.",
    pins: "Pins: only host memories of up to 800 characters that were approved through native questions or added on this screen can be pinned, up to 5 per host. Editing a memory so it no longer qualifies, or deleting it, removes the pin.",
    create: "Adding: choose a host, project or workspace scope and add a memory of up to 800 characters. Its source is recorded as settings-create and no confirmations record is created. Only host memories can be pinned while adding.",
    auto: "Automatic learning and reuse: they run only in top-level interactive sessions of Claude Code, Codex, OMP and Antigravity. Background, internal, child and scheduled sessions and sessions labeled smem-auto=off are excluded. Automatic learning stores only explicit lasting directives such as 'For future work,' and procedures whose tests passed in the same turn. Automatic reuse finds up to 5 memories in the current project (or workspace when there is no project) and common memories of the same host.",
    lookup: "memory_lookup: agents look up approved memories for project, host or current workspace scopes. A query (every word must match) and a limit (default 20, maximum 50) are available; results report the total, whether they were truncated and only the verification type instead of the stored source.",
    child: "Child sessions: sessions with a parent agent get no startup instructions and no memory_propose; only memory_lookup is offered.",
    edit: "Editing: an edited approved memory gets a settings-edit source, leaves the startup instructions and stays available through memory_lookup. Memories added on this screen keep their settings-create source when edited. An edited automatic memory must pass the same safety check as automatic learning (safeText) and is marked with a settings-edit source. The previous source is kept in original.",
    delete: "Deletion: only the selected memory row is deleted and confirmations records are kept, so a repeated approval does not restore it. Startup instructions or lookup results already delivered to running sessions are not withdrawn. A deleted automatic memory can be learned again when the same directive appears again.",
    scope: "Editing, deleting, adding and pinning are available only on this settings screen and are not offered to AI tools.",
  },
};

const dictionaries = { ko, en };
type Dictionary = typeof ko;

function named(names: Record<string, string>, key: string) {
  return names[key] ?? key;
}

async function listWorkspaces(paseo: PaseoApi) {
  const entries: Target[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result = await paseo.workspaces.list({ page: cursor ? { limit: 100, cursor } : { limit: 100 } });
    entries.push(...result.entries.map((workspace) => ({ id: workspace.id, name: workspace.title ?? workspace.name })));
    const next = result.pageInfo.nextCursor;
    if (!result.pageInfo.hasMore || !next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  return entries;
}

function Button({ theme, label, onPress, disabled, selected }: { theme: Theme; label: string; onPress: () => void; disabled?: boolean; selected?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled, selected }} disabled={disabled} onPress={onPress}
    style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 6, opacity: disabled ? 0.5 : 1, backgroundColor: selected ? theme.colors.accent : theme.colors.surface0 }}>
    <Text style={{ color: selected ? theme.colors.accentForeground : theme.colors.foreground }}>{label}</Text>
  </Pressable>;
}

function Badge({ theme, label }: { theme: Theme; label: string }) {
  return <Text style={{ color: theme.colors.foregroundMuted, backgroundColor: theme.colors.surface2, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2, fontSize: 12 }}>{label}</Text>;
}

function Section({ theme, title, children }: { theme: Theme; title: string; children: ReactNode }) {
  return <View style={{ gap: 8, padding: 12, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.surface1 }}>
    <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>{title}</Text>
    {children}
  </View>;
}

function Row({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{children}</View>;
}

function Line({ theme, label, value, color }: { theme: Theme; label: string; value: string; color?: string }) {
  return <Text style={{ color: theme.colors.foregroundMuted }}>{label}: <Text style={{ color: color ?? theme.colors.foreground }}>{value}</Text></Text>;
}

function TargetChips({ theme, targets, selected, empty, onSelect }: { theme: Theme; targets: Target[]; selected?: string; empty: string; onSelect: (id: string) => void }) {
  if (!targets.length) return <Text style={{ color: theme.colors.foregroundMuted }}>{empty}</Text>;
  return <Row>{targets.map((target) => <Button key={target.id} theme={theme} label={target.name || target.id} selected={selected === target.id} onPress={() => onSelect(target.id)} />)}</Row>;
}

function StatusDetails({ theme, status, t, selections }: { theme: Theme; status: Status; t: Dictionary["status"]; selections: Dictionary["selections"] }) {
  const connection = status.connected ? t.connected : status.lastError ? t.failed : t.unset;
  const tone = status.connected ? theme.colors.statusSuccess : status.lastError ? theme.colors.statusDanger : theme.colors.statusWarning;
  const wal = status.journalMode === null ? "-" : status.journalMode.toLowerCase() === "wal" ? "WAL" : `${status.journalMode} (${t.notWal})`;
  const counted = (count: number | null) => count === null ? t.notCreated : t.count(count);
  return <>
    <Line theme={theme} label={t.connection} value={connection} color={tone} />
    {status.lastError && <Line theme={theme} label={t.error} value={status.lastError} color={theme.colors.statusDanger} />}
    <Line theme={theme} label={t.configuredPath} value={status.configuredPath ?? t.none} />
    <Line theme={theme} label={t.connectedPath} value={status.connectedPath ?? t.none} />
    <Line theme={theme} label={t.journal} value={wal} />
    <Line theme={theme} label="busy_timeout" value={`${status.busyTimeoutMs}ms`} />
    <Line theme={theme} label={t.fts} value={status.connected ? status.ftsReady ? t.ready : t.none : "-"} />
    {status.counts && <>
      <Line theme={theme} label={t.approved} value={t.count(status.counts.approved)} />
      <Line theme={theme} label={t.startup} value={t.startupCount(status.counts.startup)} />
      <Line theme={theme} label={t.pinned} value={t.count(status.counts.pinned)} />
      <Text style={{ color: theme.colors.foregroundMuted }}>{t.pinRule}</Text>
      <Line theme={theme} label={t.auto} value={t.count(status.counts.auto)} />
    </>}
    {status.weekly && <>
      <Line theme={theme} label={t.weeklyRuns} value={counted(status.weekly.runs)} />
      <Line theme={theme} label={t.weeklyMemories} value={counted(status.weekly.memories)} />
      {status.weekly.latest && <Line theme={theme} label={t.weeklyLatest} value={`${status.weekly.latest.week} (${named(selections, status.weekly.latest.selection)})`} />}
    </>}
    <Line theme={theme} label={t.autoLearn} value={status.autoMemory.learn ? t.on : t.off} />
    <Line theme={theme} label={t.autoUse} value={status.autoMemory.use ? t.on : t.off} />
  </>;
}

export function MemorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const paseo = usePaseo();
  const getStatus = useRpc(memoryStatus);
  const search = useRpc(memorySearch);
  const edit = useRpc(memoryEdit);
  const remove = useRpc(memoryDelete);
  const pin = useRpc(memoryPin);
  const create = useRpc(memoryCreate);
  const [language, setLanguage] = useState<Language>("ko");
  const [status, setStatus] = useState<Status>();
  const [statusError, setStatusError] = useState<string>();
  const [directory, setDirectory] = useState<Directory>({ hosts: [], projects: [], workspaces: [] });
  const [kind, setKind] = useState<Kind>("approved");
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState("");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>();
  const [result, setResult] = useState<SearchResult>();
  const [listError, setListError] = useState<string>();
  const [editing, setEditing] = useState<{ key: string; text: string }>();
  const [deleting, setDeleting] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  const [createScope, setCreateScope] = useState<ScopeKind>("host");
  const [createTarget, setCreateTarget] = useState<string>();
  const [createText, setCreateText] = useState("");
  const [createPin, setCreatePin] = useState(false);
  const [createNotice, setCreateNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const statusRequest = useRef(0);
  const listRequest = useRef(0);
  const directoryRequest = useRef(0);
  const kindRef = useRef(kind);
  const appliedRef = useRef(applied);
  const scopeRef = useRef(scopeFilter);
  kindRef.current = kind;
  appliedRef.current = applied;
  scopeRef.current = scopeFilter;
  const t = dictionaries[language];
  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;

  const refreshStatus = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const next = await getStatus({});
      if (request === statusRequest.current) { setStatus(next); setStatusError(undefined); }
    } catch (e) { if (request === statusRequest.current) setStatusError(String(e)); }
  }, [getStatus]);
  const refreshList = useCallback(async (nextKind: Kind, nextQuery: string, nextScope: ScopeFilter) => {
    const request = ++listRequest.current;
    try {
      const next = await search({ kind: nextKind, query: nextQuery, scope: nextScope });
      if (request === listRequest.current) { setResult(next); setListError(undefined); setEditing(undefined); setDeleting(undefined); }
    } catch (e) { if (request === listRequest.current) { setResult(undefined); setListError(String(e)); } }
  }, [search]);
  const loadDirectory = useCallback(async () => {
    const request = ++directoryRequest.current;
    const [hosts, projects, workspaces] = await Promise.allSettled([paseo.hosts.list(), paseo.projects.list(), listWorkspaces(paseo)]);
    if (request !== directoryRequest.current) return;
    setDirectory({
      hosts: hosts.status === "fulfilled" ? [{ id: hosts.value.self.serverId, name: hosts.value.self.label },
        ...hosts.value.hosts.flatMap((host) => host.serverId ? [{ id: host.serverId, name: host.label ?? "" }] : [])] : [],
      projects: projects.status === "fulfilled" ? projects.value.projects.map((project) => ({ id: project.projectId, name: project.projectCustomName ?? project.projectDisplayName })) : [],
      workspaces: workspaces.status === "fulfilled" ? workspaces.value : [],
    });
  }, [paseo]);
  useEffect(() => { void refreshStatus(); void refreshList("approved", "", undefined); void loadDirectory(); }, [refreshStatus, refreshList, loadDirectory]);

  function scopeLabel(scope: { kind: string; id: string }) {
    const targets = scope.kind === "host" ? directory.hosts : scope.kind === "project" ? directory.projects : scope.kind === "workspace" ? directory.workspaces : [];
    const name = targets.find((target) => target.id === scope.id)?.name;
    return name ? `${named(t.scopes, scope.kind)} · ${name} (${scope.id})` : `${named(t.scopes, scope.kind)} · ${scope.id}`;
  }
  function reload() {
    setEditing(undefined);
    setDeleting(undefined);
    void refreshStatus();
    void refreshList(kindRef.current, appliedRef.current, scopeRef.current);
  }
  function switchKind(next: Kind) {
    if (next === kind) return;
    kindRef.current = next;
    setKind(next);
    setResult(undefined);
    setNotice(undefined);
    reload();
  }
  function changeScope(next: ScopeFilter) {
    scopeRef.current = next;
    setScopeFilter(next);
    setResult(undefined);
    setNotice(undefined);
    reload();
  }
  function submitSearch() {
    appliedRef.current = query;
    setApplied(query);
    setNotice(undefined);
    reload();
  }
  async function change(item: Managed, action: Action) {
    if (!result || busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const { generation } = result;
      const base = { generation, expectedText: item.text, expectedSourceHash: item.sourceHash };
      const target = item.kind === "approved"
        ? { kind: "approved" as const, ...base, id: item.id }
        : { kind: "auto" as const, ...base, rowid: item.rowid, hostId: item.hostId, scope: item.scope };
      let outcome: Outcome;
      if (action.type === "delete") outcome = (await remove(target)).status;
      else if (action.type === "edit") {
        const edited = await edit({ ...target, text: action.text });
        outcome = edited.unpinned ? "updatedUnpinned" : edited.status;
      } else {
        if (target.kind !== "approved") return;
        outcome = (await pin({ ...target, pinned: action.pinned })).status;
      }
      setNotice({ kind: "outcome", status: outcome });
      if (outcome !== "invalid" && outcome !== "duplicate" && outcome !== "limit_reached" && outcome !== "ineligible") reload();
    } catch (e) { setNotice({ kind: "error", detail: String(e) }); }
    finally { setBusy(false); }
  }
  async function submitCreate() {
    const generation = status?.connected ? status.generation : null;
    const scope = createScope === "host" ? { kind: "host" as const } : createTarget ? { kind: createScope, id: createTarget } : undefined;
    if (!generation || !scope || busy) return;
    setBusy(true);
    setCreateNotice(undefined);
    const submitted = createText;
    try {
      const { status: outcome } = await create({ generation, scope, text: submitted, pin: createScope === "host" && createPin });
      setCreateNotice({ kind: "outcome", status: outcome });
      if (outcome === "created") {
        setCreateText((current) => current === submitted ? "" : current);
        setCreatePin(false);
      }
      if (outcome === "created" || outcome === "conflict") reload();
    } catch (e) { setCreateNotice({ kind: "error", detail: String(e) }); }
    finally { setBusy(false); }
  }
  function describe(value: Notice) {
    return value.kind === "outcome" ? t.outcomes[value.status] : t.error(value.detail);
  }

  const createReady = Boolean(status?.connected && status.generation);
  const createLength = [...createText.trim()].length;
  const filterTargets = scopeFilter?.kind === "project" ? directory.projects : scopeFilter?.kind === "workspace" ? directory.workspaces : undefined;
  const createTargets = createScope === "project" ? directory.projects : createScope === "workspace" ? directory.workspaces : undefined;

  return <ScrollView style={{ backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 16, gap: layout.compact ? 12 : 16 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
      <Button theme={theme} label="한국어" selected={language === "ko"} onPress={() => setLanguage("ko")} />
      <Button theme={theme} label="English" selected={language === "en"} onPress={() => setLanguage("en")} />
    </View>
    <Section theme={theme} title={t.sections.status}>
      {status && <StatusDetails theme={theme} status={status} t={t.status} selections={t.selections} />}
      {!status && !statusError && <Text style={{ color: muted }}>{t.status.loading}</Text>}
      {statusError && <Text style={{ color: theme.colors.statusDanger }}>{t.status.loadFailed(statusError)}</Text>}
      <Row><Button theme={theme} label={t.buttons.refresh} onPress={() => { void refreshStatus(); void loadDirectory(); }} /></Row>
    </Section>
    <Section theme={theme} title={t.sections.database}>
      <DatabaseSettings theme={theme} layout={layout} language={language} initialPath={status?.configuredPath ?? undefined} onChanged={() => reload()} />
    </Section>
    <Section theme={theme} title={t.sections.guide}>
      {guideKeys.map((key) => <Text key={key} style={{ color }}>{`• ${t.guide[key]}`}</Text>)}
    </Section>
    <Section theme={theme} title={t.sections.create}>
      {!createReady && <Text style={{ color: muted }}>{t.createForm.disabled}</Text>}
      <Text style={{ color: muted }}>{t.createForm.scope}</Text>
      <Row>{scopeKinds.map((scopeKind) => <Button key={scopeKind} theme={theme} label={named(t.scopes, scopeKind)} selected={createScope === scopeKind} disabled={busy}
        onPress={() => { setCreateScope(scopeKind); setCreateTarget(undefined); if (scopeKind !== "host") setCreatePin(false); }} />)}</Row>
      {createTargets && <>
        <Text style={{ color: muted }}>{t.createForm.target}</Text>
        <TargetChips theme={theme} targets={createTargets} selected={createTarget} empty={t.createForm.noTargets} onSelect={setCreateTarget} />
      </>}
      <TextInput value={createText} onChangeText={setCreateText} editable={!busy} multiline placeholder={t.createForm.placeholder} placeholderTextColor={muted}
        style={{ color, minHeight: 72, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, padding: 8 }} />
      <Text style={{ color: createLength > 800 ? theme.colors.statusDanger : muted }}>{t.createForm.length(createLength)}</Text>
      {createScope === "host" && <Pressable accessibilityRole="switch" accessibilityState={{ checked: createPin, disabled: busy }} disabled={busy} onPress={() => setCreatePin(!createPin)}>
        <Text style={{ color }}>{t.createForm.pin(createPin)}</Text>
      </Pressable>}
      <Row><Button theme={theme} label={t.buttons.add} disabled={!createReady || busy || !createLength || createLength > 800 || (createScope !== "host" && !createTarget)} onPress={() => void submitCreate()} /></Row>
      {createNotice && <Text style={{ color: theme.colors.statusWarning }}>{describe(createNotice)}</Text>}
    </Section>
    <Section theme={theme} title={t.sections.manage}>
      <Row>
        <Button theme={theme} label={t.buttons.approved} selected={kind === "approved"} onPress={() => switchKind("approved")} />
        <Button theme={theme} label={t.buttons.auto} selected={kind === "auto"} onPress={() => switchKind("auto")} />
      </Row>
      <Text style={{ color: muted }}>{t.filter}</Text>
      <Row>
        <Button theme={theme} label={t.buttons.all} selected={!scopeFilter} onPress={() => changeScope(undefined)} />
        {scopeKinds.map((scopeKind) => <Button key={scopeKind} theme={theme} label={named(t.scopes, scopeKind)} selected={scopeFilter?.kind === scopeKind} onPress={() => changeScope({ kind: scopeKind })} />)}
      </Row>
      {scopeFilter && filterTargets && <TargetChips theme={theme} targets={filterTargets} selected={scopeFilter.id} empty={t.createForm.noTargets} onSelect={(id) => changeScope({ kind: scopeFilter.kind, id })} />}
      <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 8 }}>
        <TextInput value={query} onChangeText={setQuery} onSubmitEditing={submitSearch} placeholder={t.searchPlaceholder} placeholderTextColor={muted}
          style={{ flex: layout.compact ? undefined : 1, color, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, padding: 8 }} />
        <Button theme={theme} label={t.buttons.search} onPress={submitSearch} />
      </View>
      {notice && <Text style={{ color: theme.colors.statusWarning }}>{describe(notice)}</Text>}
      {listError && <Text style={{ color: theme.colors.statusDanger }}>{t.listFailed(listError)}</Text>}
      {!result && !listError && <Text style={{ color: muted }}>{t.listLoading}</Text>}
      {result && <Text style={{ color: muted }}>{t.summary(result.total, result.memories.length, result.truncated)}</Text>}
      {result?.memories.map((item) => {
        const key = item.kind === "approved" ? `${result.generation}:approved:${item.id}:${item.sourceHash}` : `${result.generation}:auto:${item.rowid}:${item.sourceHash}`;
        const draft = editing?.key === key ? editing.text : undefined;
        return <View key={key} style={{ gap: 6, padding: 10, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, backgroundColor: theme.colors.surface0 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Badge theme={theme} label={scopeLabel(item.scope)} />
            {item.kind === "auto" && <Badge theme={theme} label={named(t.categories, item.category)} />}
            {item.kind === "approved" && item.pinned && <Badge theme={theme} label={t.badges.pinned} />}
            {item.kind === "approved" && item.startup && <Badge theme={theme} label={t.badges.startup} />}
            {item.kind === "approved" && item.created && <Badge theme={theme} label={t.badges.created} />}
            {item.kind === "approved" && item.edited && <Badge theme={theme} label={t.badges.edited} />}
            {item.kind === "auto" && item.edited && <Badge theme={theme} label={t.badges.manual} />}
          </View>
          {draft === undefined
            ? <Text style={{ color }}>{item.text}</Text>
            : <TextInput value={draft} onChangeText={(text) => setEditing({ key, text })} multiline={item.kind === "approved"}
              style={{ color, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, padding: 8 }} />}
          <Row>
            {draft !== undefined ? <>
              <Button theme={theme} label={t.buttons.save} disabled={busy || !draft.trim()} onPress={() => void change(item, { type: "edit", text: draft })} />
              <Button theme={theme} label={t.buttons.cancel} disabled={busy} onPress={() => setEditing(undefined)} />
            </> : deleting === key ? <>
              <Button theme={theme} label={t.buttons.confirmDelete} disabled={busy} onPress={() => void change(item, { type: "delete" })} />
              <Button theme={theme} label={t.buttons.cancel} disabled={busy} onPress={() => setDeleting(undefined)} />
            </> : <>
              <Button theme={theme} label={t.buttons.edit} disabled={busy} onPress={() => { setDeleting(undefined); setEditing({ key, text: item.text }); }} />
              <Button theme={theme} label={t.buttons.remove} disabled={busy} onPress={() => { setEditing(undefined); setDeleting(key); }} />
              {item.kind === "approved" && item.pinned && <Button theme={theme} label={t.buttons.unpin} disabled={busy} onPress={() => void change(item, { type: "pin", pinned: false })} />}
              {item.kind === "approved" && !item.pinned && item.pinnable && <Button theme={theme} label={t.buttons.pin} disabled={busy} onPress={() => void change(item, { type: "pin", pinned: true })} />}
            </>}
          </Row>
        </View>;
      })}
    </Section>
  </ScrollView>;
}
