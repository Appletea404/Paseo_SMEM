import { usePaseo, useRpc, useSettings, type PluginPaseoApi, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { z } from "zod";
import { memoryCreate, memoryDelete, memoryEdit, memoryPin, memorySearch, memoryStatus, type StyleOverlap } from "../shared/contracts.ts";
import { ActionButton, Badge, Banner, Disclosure, Divider, Field, font, KeyValueList, Row, Section, Segmented, SettingRow, SwitchRow } from "./controls.tsx";
import { DatabaseSettings, type Language } from "./memory.tsx";
import { ChatEditsSwitch } from "./memory-change.tsx";
import { MemoryCleanupSection } from "./memory-cleanup.tsx";
import { StyleRuleEditor } from "./style-rules.tsx";
import { StyleComparison } from "./style-comparison.tsx";
import { AgentSettings, SettingsFeedback } from "./agent-settings.tsx";
import { RecapSettingsSection } from "./recap-settings.tsx";
import { preferences } from "../shared/agents.ts";

type PaseoApi = PluginPaseoApi;
type Theme = PluginSurfaceProps["theme"];
type Status = z.output<typeof memoryStatus.output>;
type SearchResult = z.output<typeof memorySearch.output>;
type Managed = SearchResult["memories"][number];
type Kind = Managed["kind"] | "style";
type Page = "rules" | "memories" | "recaps" | "agents" | "connection";
type ScopeKind = "host" | "project" | "workspace";
type ScopeFilter = { kind: ScopeKind; id?: string } | undefined;
type Target = { id: string; name: string };
type Directory = { hosts: Target[]; projects: Target[]; workspaces: Target[] };
type Outcome = Exclude<z.output<typeof memoryEdit.output>["status"], "overlap"> | z.output<typeof memoryDelete.output>["status"] | z.output<typeof memoryPin.output>["status"]
  | z.output<typeof memoryCreate.output>["status"] | "updatedUnpinned" | "restored";
type Notice = { kind: "outcome"; status: Outcome } | { kind: "error"; detail: string };
type Action = { type: "edit"; text: string; overlapToken?: string } | { type: "delete" } | { type: "pin"; pinned: boolean };

function memoryKey(generation: string, item: Managed) {
  return item.kind === "approved" ? `${generation}:approved:${item.id}:${item.sourceHash}` : `${generation}:auto:${item.rowid}:${item.sourceHash}`;
}

const guideKeys = ["kinds", "scope", "startup", "titles", "authority", "manage", "changes", "cleanup", "usage"] as const;
const scopeKinds: ScopeKind[] = ["host", "project", "workspace"];
const successOutcomes = new Set<Outcome>(["updated", "restored", "deleted", "created", "pinned", "unpinned"]);

const ko = {
  sections: { title: "장기기억과 에이전트", general: "연결 상태", database: "데이터베이스", create: "승인 기억 추가", manage: "기억 관리", guide: "사용 안내", automatic: "자동 기억", chat: "대화 중 관리" },
  pages: { rules: "저장 규칙", memories: "저장된 기억", recaps: "작업 요약", agents: "에이전트 연결", connection: "DB·안내" },
  connect: "기억을 저장하려면 먼저 ‘DB·안내’에서 데이터베이스를 열어 주세요.",
  paused: "자동 학습이 꺼져 있습니다. 규칙을 적용하려면 위에서 자동 학습을 켜 주세요.",
  empty: "저장된 스타일이 없습니다. ‘저장 규칙’에 등록한 말머리로 답변 방식을 요청해 보세요.",
  styleHint: "저장된 스타일을 수정하거나 삭제할 수 있습니다. 열린 대화는 에이전트를 다시 불러오면 변경 사항이 반영됩니다.",
  endingHint: "범위별 최신 말끝만 전달합니다. 프로젝트·워크스페이스 설정이 호스트보다 우선합니다. 열린 대화는 에이전트를 다시 불러오세요.",
  latestEnding: "최신 말끝", oldEnding: "이전 말끝", previousStyle: "이전 스타일", restoreStyle: "다시 사용",
  status: {
    connection: "연결 상태", connected: "연결됨", failed: "연결 오류", unset: "미설정", error: "오류", dbPath: "DB 경로",
    mismatch: (configured: string, connected: string) => `설정된 경로와 실제 연결된 경로가 다릅니다. 설정: ${configured} · 연결: ${connected}`,
    summary: "현재 상태", approved: "승인 기억", auto: "자동 기억", pinned: "고정 기억",
    startupLabel: "시작 전달", startupRule: "고정한 호스트는 고정 기억만 최대 5개, 고정이 없는 호스트는 대화에서 승인한 800자 이하 최근 호스트 기억을 최대 5개까지 자동으로 고릅니다.",
    startupCandidates: "자동 전달 후보", wholeDb: (count: number) => `${count}개 · DB 전체`,
    autoLabel: "자동 기억 동작", autoSummary: (learn: boolean, use: boolean) => `학습 ${learn ? "켜짐" : "꺼짐"} · 재사용 ${use ? "켜짐" : "꺼짐"}`,
    diagnostics: "진단 정보", details: "자세히", hide: "접기",
    configuredPath: "설정 경로", connectedPath: "연결 경로", none: "없음", journal: "저널 모드", notWal: "WAL 아님",
    fts: "FTS5 검색 색인", ready: "준비됨", weeklyRuns: "주간 스캔", weeklyMemories: "주간 기억", weeklyLatest: "최근 주간 스캔", notCreated: "미생성",
    count: (count: number) => `${count}개`,
    loading: "상태를 불러오는 중입니다.",
    loadFailed: (detail: string) => `상태를 불러오지 못했습니다: ${detail}`,
  },
  selections: { applied: "선택 적용", criteria_unset: "선택 기준 미설정" },
  scopes: { host: "호스트", project: "프로젝트", workspace: "워크스페이스" },
  categories: { preference: "선호", procedure: "절차", style: "스타일" },
  badges: { startup: "자동 전달 후보", pinned: "고정됨", created: "이 화면에서 추가", edited: "수정됨 · 시작 전달 제외", manual: "수정됨" },
  buttons: {
    refresh: "새로고침", approved: "승인 기억", auto: "자동 전체", style: "스타일", search: "검색", save: "저장", cancel: "취소", confirmDelete: "삭제 확인",
    edit: "수정", remove: "삭제", pin: "고정", unpin: "고정 해제", add: "추가", all: "전체",
  },
  manage: { kind: "종류", scope: "범위", target: "대상", search: "검색" },
  createForm: {
    scope: "범위", target: "대상", content: "내용", noTargets: "선택할 대상이 없습니다.", placeholder: "기억할 내용 (800자 이하)",
    length: (count: number) => `${count}/800자`,
    pin: "새 대화에 고정 전달", pinHint: "켜면 이 호스트에서 새로 시작하는 최상위 대화에 이 기억이 전달됩니다. 호스트별 최대 5개입니다.",
    disabled: "DB가 연결되어 있어야 추가할 수 있습니다.",
  },
  searchPlaceholder: "검색어 (입력한 단어를 모두 포함)",
  listLoading: "목록을 불러오는 중입니다.",
  listFailed: (detail: string) => `목록을 불러오지 못했습니다: ${detail}`,
  summary: (total: number, shown: number, truncated: boolean) => `${total}개 일치${truncated ? ` · 최근 ${shown}개만 표시합니다. 검색어나 범위로 좁혀 주세요.` : ""}`,
  error: (detail: string) => `오류: ${detail}`,
  outcomes: {
    updated: "수정했습니다.",
    restored: "선택한 스타일을 다시 사용합니다.",
    updatedUnpinned: "수정했습니다. 고정 조건을 벗어나 고정이 해제되었습니다.",
    deleted: "삭제했습니다.",
    created: "기억을 추가했습니다.",
    pinned: "고정했습니다. 새 대화가 시작될 때 전달됩니다.",
    unpinned: "고정을 해제했습니다.",
    conflict: "목록을 불러온 뒤 기억이나 DB가 바뀌었습니다. 목록을 새로 불러왔으니 다시 확인해 주세요.",
    not_found: "기억을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.",
    duplicate: "같은 범위에 같은 내용의 자동 기억이 이미 있습니다.",
    invalid: "자동 기억은 320자 이하 한 줄이어야 하며, 경로·주소·이메일·비밀 정보·일회성 표현을 포함할 수 없습니다.",
    limit_reached: "이 호스트에는 이미 고정 기억이 5개 있습니다. 하나를 해제한 뒤 다시 시도해 주세요.",
    ineligible: "이 기억은 고정할 수 없습니다. 호스트 범위의 800자 이하 기억 중, 수정하지 않은 대화 승인 기억이나 이 화면에서 추가한 기억만 고정할 수 있습니다.",
    missing_target: "선택한 호스트·프로젝트·워크스페이스를 찾을 수 없습니다.",
  },
  guide: {
    kinds: { label: "기억 종류", text: "등록한 말머리 뒤에 짧은 지시를 한 줄로 적어 주세요. 정형 답변 스타일과 검증된 테스트 절차는 조건을 만족하면 자동 저장되며, 일반 작업·응답 선호는 AI가 문구를 정리해 대화창의 확인 카드로 제안합니다. 반복 요청은 저장 규칙에서 횟수와 처리 방식을 선택할 수 있습니다. 횟수는 원문 없이 해시로 집계합니다. 질문·일회성 요청·민감한 정보는 자동 저장에서 제외합니다." },
    scope: { label: "범위", text: "새 자동 기억은 이 호스트의 모든 프로젝트에서 공유합니다. ‘앞으로 이 프로젝트에서만’ 또는 ‘앞으로 이 워크스페이스에서만’으로 시작하면 해당 범위에만 저장합니다. 확인 카드에서도 범위를 선택할 수 있습니다. 같은 DB와 범위를 쓰는 사람에게 보이므로 민감한 정보는 입력하지 마세요." },
    startup: { label: "대화 시작과 재개", text: "자동 재사용을 켜면 시작 지시문을 지원하는 에이전트에 스타일 최대 5개와 작업 선호·절차 합계 최대 5개를 전달합니다. 같은 종류의 스타일은 워크스페이스, 프로젝트, 호스트 순으로 우선합니다. 새 대화에는 호스트에 고정한 승인 기억도 최대 5개 전달합니다. 고정 항목이 없으면 대화에서 승인한 최근 호스트 기억 중 800자 이하를 최대 5개 전달합니다. 하위 세션에는 자동 전달하지 않습니다." },
    titles: { label: "최근 요약 제목", text: "‘작업 요약’ 탭에서 ‘새 대화에 최근 요약 제목 표시’를 켜면 프로젝트의 새 대화에 최근 작업 요약 제목을 최대 5개, 전체 400자(토큰 수가 아닌 글자 수) 이내로 전달합니다. 요약 본문은 전달하지 않습니다. 처음에는 꺼져 있습니다." },
    authority: { label: "권한", text: "기억은 참고 정보일 뿐 권한을 주지 않으며, 현재 요청과 프로젝트 지침이 항상 우선합니다." },
    manage: { label: "관리", text: "승인 기억의 추가·고정과 모든 기억의 수정·삭제는 이 화면에서 할 수 있으며, 이 화면에 접근할 수 있는 누구나 공유 기억을 바꿀 수 있습니다. 반복 요청 확인 카드는 대화창에서 문구를 고쳐 자동 기억으로 저장하거나 건너뛰거나 다시 묻지 않게 할 수 있습니다. 대화에서 승인한 기억은 수정하면 시작 전달에서 제외되지만, 이 화면에서 추가한 기억은 호스트 범위·800자 이하 조건을 유지하면 고정도 유지됩니다. 삭제해도 기존 승인 기록은 남고, 이미 진행 중인 대화에 전달된 내용은 회수되지 않으며, 삭제한 자동 기억은 같은 지시가 다시 나오면 재학습될 수 있습니다." },
    changes: { label: "대화 중 수정·삭제", text: "‘저장 규칙’에서 켜면 저장된 기억을 수정하거나 삭제해 달라고 직접 요청했을 때 확인 카드가 나타납니다. 삭제는 활성 기억에서 항목을 제거한다는 뜻입니다. 대화 기록, 과거 승인 기록, 백업에 남은 내용이나 진행 중인 대화에 이미 전달된 내용은 지우지 않습니다." },
    cleanup: { label: "기억 정리", text: "‘저장된 기억’에서 켜고 직접 시작합니다. 90일 넘게 쓰지 않은 기억은 이 호스트에서만 확인합니다. AI 실행용 프로젝트를 선택하면 해당 범위의 기억 원문(최대 60개)을 지정한 구독제 CLI로 보내 중복과 모순을 찾습니다. 민감정보로 보이는 항목, 스타일, 절차는 보내지 않습니다. 모든 제안은 하나씩 확인해야 적용됩니다." },
    usage: { label: "사용량 집계", text: "에이전트가 검색해 받은 기억의 횟수와 마지막 사용 시각을 이 DB에만 기록합니다. 검색어는 저장하지 않습니다. 검색 순위와 미사용 기억 확인에 사용하며, 대화 시작 때 전달한 기억과 이 화면에서 본 기억은 세지 않습니다." },
  },
};

const en: typeof ko = {
  sections: { title: "Memory & agents", general: "Connection status", database: "Database", create: "Add approved memory", manage: "Manage memories", guide: "How it works", automatic: "Automatic memory", chat: "Managing in chat" },
  pages: { rules: "Rules", memories: "Memories", recaps: "Recaps", agents: "Agents", connection: "Setup & help" },
  connect: "Open a database in Setup & help to save memories.",
  paused: "Learning is off. Turn it on above to use these rules.",
  empty: "No styles saved yet. Start a request with a phrase from Rules to set a response style.",
  styleHint: "You can edit or delete saved styles here. Reload an open agent to pick up changes.",
  endingHint: "Only the latest ending is sent. Project or workspace endings take priority over host defaults. Reload an open agent to pick up changes.",
  latestEnding: "Latest ending", oldEnding: "Previous ending", previousStyle: "Previous style", restoreStyle: "Use again",
  status: {
    connection: "Connection", connected: "Connected", failed: "Connection error", unset: "Not configured", error: "Error", dbPath: "Database path",
    mismatch: (configured: string, connected: string) => `The configured path differs from the connected path. Configured: ${configured} · Connected: ${connected}`,
    summary: "Current status", approved: "Approved memories", auto: "Automatic memories", pinned: "Pinned memories",
    startupLabel: "Startup", startupRule: "A host with pins gets only its pinned memories (up to 5); a host without pins gets up to 5 recent conversation-approved host memories of up to 800 characters chosen automatically.",
    startupCandidates: "Startup candidates", wholeDb: (count: number) => `${count} · whole DB`,
    autoLabel: "Automatic memory", autoSummary: (learn: boolean, use: boolean) => `Learning ${learn ? "on" : "off"} · Reuse ${use ? "on" : "off"}`,
    diagnostics: "Diagnostics", details: "Details", hide: "Hide",
    configuredPath: "Configured path", connectedPath: "Connected path", none: "None", journal: "Journal mode", notWal: "not WAL",
    fts: "FTS5 search index", ready: "Ready", weeklyRuns: "Weekly scans", weeklyMemories: "Weekly memories", weeklyLatest: "Latest weekly scan", notCreated: "Not created",
    count: (count: number) => `${count}`,
    loading: "Loading status.",
    loadFailed: (detail: string) => `Status could not be loaded: ${detail}`,
  },
  selections: { applied: "Selection applied", criteria_unset: "Criteria unset" },
  scopes: { host: "Host", project: "Project", workspace: "Workspace" },
  categories: { preference: "Preference", procedure: "Procedure", style: "Style" },
  badges: { startup: "Startup candidate", pinned: "Pinned", created: "Added here", edited: "Edited · not sent at startup", manual: "Edited" },
  buttons: {
    refresh: "Refresh", approved: "Approved", auto: "All automatic", style: "Styles", search: "Search", save: "Save", cancel: "Cancel", confirmDelete: "Confirm delete",
    edit: "Edit", remove: "Delete", pin: "Pin", unpin: "Unpin", add: "Add", all: "All",
  },
  manage: { kind: "Kind", scope: "Scope", target: "Target", search: "Search" },
  createForm: {
    scope: "Scope", target: "Target", content: "Content", noTargets: "No targets are available.", placeholder: "What to remember (up to 800 characters)",
    length: (count: number) => `${count}/800 characters`,
    pin: "Pin for new conversations", pinHint: "When on, this memory is sent to new top-level conversations started on this host. Up to 5 per host.",
    disabled: "Connect a database to add memories.",
  },
  searchPlaceholder: "Search (every word must match)",
  listLoading: "Loading the list.",
  listFailed: (detail: string) => `The list could not be loaded: ${detail}`,
  summary: (total: number, shown: number, truncated: boolean) => `${total} matches${truncated ? ` · showing the ${shown} most recent. Narrow the search or scope to see others.` : ""}`,
  error: (detail: string) => `Error: ${detail}`,
  outcomes: {
    updated: "Updated.",
    restored: "The selected style is back in use.",
    updatedUnpinned: "Updated. It no longer qualifies for pinning, so it was unpinned.",
    deleted: "Deleted.",
    created: "Memory added.",
    pinned: "Pinned. It will be sent when new conversations start.",
    unpinned: "Unpinned.",
    conflict: "The memory or the DB changed after the list was loaded. The list has been reloaded; please check it again.",
    not_found: "The memory could not be found. It may already have been deleted.",
    duplicate: "An automatic memory with the same content already exists in the same scope.",
    invalid: "Automatic memories must be a single line of up to 320 characters without paths, addresses, email addresses, secrets or one-off wording.",
    limit_reached: "This host already has 5 pinned memories. Unpin one and try again.",
    ineligible: "This memory cannot be pinned. Only host memories of up to 800 characters that were approved in a conversation and not edited, or that were added here, can be pinned.",
    missing_target: "The selected host, project or workspace could not be found.",
  },
  guide: {
    kinds: { label: "Kinds", text: "Use a single line with a registered phrase to set a preference. Recognized response styles and verified test procedures can save automatically, while general standing preferences are refined into an editable confirmation card in chat before saving. Choose the threshold and action for repeated requests under Rules. Repetitions are counted by hash. Questions, one-off requests and sensitive information are excluded from automatic saving." },
    scope: { label: "Scope", text: "New automatic memories default to all projects on this host. Specify “in this project only” or “in this workspace only” after a phrase such as “From now on” to limit a memory. You can also choose a scope on confirmation cards. Keep sensitive information out of shared memories." },
    startup: { label: "Starting and resuming", text: "With reuse enabled, supported providers receive up to five styles and five preferences or procedures on each open. Workspace styles take precedence over project styles, then host defaults. New conversations also get up to five pinned host memories or, if none are pinned, up to five recent conversation-approved host memories of 800 characters or fewer. Child sessions receive neither automatically." },
    titles: { label: "Recent recap titles", text: "Turn on “Show recent recap titles in new conversations” under Recaps to give new conversations in a project up to five recent recap titles, within 400 characters in total (characters, not tokens). Summaries are not included. Off by default." },
    authority: { label: "Authority", text: "Memories are reference information only and grant no permissions; the current request and project instructions always take precedence." },
    manage: { label: "Managing", text: "Adding and pinning approved memories and editing or deleting any memory happen on this screen, and anyone with access to it can change shared memories. Repeated-request confirmation cards in the conversation let you edit the wording and save it as an automatic memory, skip it or stop being asked. Editing a memory approved in a conversation removes it from startup, while a memory added here stays pinned as long as it remains a host memory of up to 800 characters. Deleting keeps existing approval records, does not withdraw what running conversations already received, and a deleted automatic memory can be learned again when the same directive appears." },
    changes: { label: "Changes in chat", text: "Turn this on under Rules to get a confirmation card when you directly ask to change or delete a saved memory. Deleting removes the entry from active memories. It does not erase conversation history, past approval records, backups or text already sent to running conversations." },
    cleanup: { label: "Memory cleanup", text: "Turn this on under Memories and start it yourself. Memories unused for over 90 days are found on this host only. If you choose a project for AI, the text of up to 60 memories in the scope is sent to your chosen subscription CLI to find duplicates and contradictions. Entries that look sensitive, styles and procedures are not sent. Every suggestion needs its own confirmation." },
    usage: { label: "Usage counts", text: "This database records how often agents receive a memory from a search, and when they last did. Search terms are not stored. The counts affect search ranking and the check for unused memories. Memories sent at startup or viewed on this screen are not counted." },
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

function TargetChips({ theme, targets, selected, empty, onSelect }: { theme: Theme; targets: Target[]; selected?: string; empty: string; onSelect: (id: string) => void }) {
  if (!targets.length) return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{empty}</Text>;
  return <Row>{targets.map((target) => <ActionButton key={target.id} theme={theme} size="sm" label={target.name || target.id} selected={selected === target.id} onPress={() => onSelect(target.id)} />)}</Row>;
}

function StatusDetails({ theme, compact, status, t, selections }: { theme: Theme; compact: boolean; status: Status; t: Dictionary["status"]; selections: Dictionary["selections"] }) {
  const { colors } = theme;
  const connection = status.connected ? t.connected : status.lastError ? t.failed : t.unset;
  const tone = status.connected ? colors.statusSuccess : status.lastError ? colors.statusDanger : colors.statusWarning;
  const wal = status.journalMode === null ? "-" : status.journalMode.toLowerCase() === "wal" ? "WAL" : `${status.journalMode} (${t.notWal})`;
  const counted = (count: number | null) => count === null ? t.notCreated : t.count(count);
  const mismatch = status.configuredPath !== status.connectedPath && Boolean(status.configuredPath || status.connectedPath);
  const summary = [
    { key: "connection", label: t.connection, value: connection, color: tone },
    ...(status.lastError ? [{ key: "error", label: t.error, value: status.lastError, color: colors.statusDanger }] : []),
    { key: "path", label: t.dbPath, value: (status.connected ? status.connectedPath : status.configuredPath) ?? t.none },
    ...(status.counts ? [
      { key: "approved", label: t.approved, value: t.count(status.counts.approved) },
      { key: "auto", label: t.auto, value: t.count(status.counts.auto) },
      { key: "pinned", label: t.pinned, value: t.wholeDb(status.counts.pinned) },
      { key: "startup", label: t.startupLabel, value: t.startupRule },
    ] : []),
    { key: "automatic", label: t.autoLabel, value: t.autoSummary(status.autoMemory.learn, status.autoMemory.use) },
  ];
  const diagnostics = [
    ...(status.counts ? [{ key: "candidates", label: t.startupCandidates, value: t.wholeDb(status.counts.startup) }] : []),
    { key: "configured", label: t.configuredPath, value: status.configuredPath ?? t.none },
    { key: "connected", label: t.connectedPath, value: status.connectedPath ?? t.none },
    { key: "journal", label: t.journal, value: wal },
    { key: "busy", label: "busy_timeout", value: `${status.busyTimeoutMs}ms` },
    { key: "fts", label: t.fts, value: status.connected ? status.ftsReady ? t.ready : t.none : "-" },
    ...(status.weekly ? [
      { key: "weeklyRuns", label: t.weeklyRuns, value: counted(status.weekly.runs) },
      { key: "weeklyMemories", label: t.weeklyMemories, value: counted(status.weekly.memories) },
      ...(status.weekly.latest ? [{ key: "weeklyLatest", label: t.weeklyLatest, value: `${status.weekly.latest.week} (${named(selections, status.weekly.latest.selection)})` }] : []),
    ] : []),
  ];
  return <>
    <SettingRow theme={theme} compact={compact} title={t.summary}><KeyValueList theme={theme} compact={compact} items={summary} /></SettingRow>
    {mismatch && <>
      <Divider theme={theme} />
      <SettingRow theme={theme} compact={compact}><Banner theme={theme} tone="warning" text={t.mismatch(status.configuredPath ?? t.none, status.connectedPath ?? t.none)} /></SettingRow>
    </>}
    <Divider theme={theme} />
    <Disclosure theme={theme} compact={compact} title={t.diagnostics} showLabel={t.details} hideLabel={t.hide}>
      <KeyValueList theme={theme} compact={compact} items={diagnostics} />
    </Disclosure>
  </>;
}

function SettingsTabs({ theme, compact, labels, page, disabled, select }: {
  theme: Theme; compact: boolean; labels: Dictionary["pages"]; page: Page; disabled: boolean; select: (page: Page) => void;
}) {
  const rows: Page[][] = compact ? [["rules", "memories", "recaps"], ["agents", "connection"]] : [["rules", "memories", "recaps", "agents", "connection"]];
  const { colors } = theme;
  return <View accessibilityRole="tablist" style={{ backgroundColor: colors.surface2, padding: 4, gap: 4, borderRadius: 10 }}>
    {rows.map((row) => <View key={row[0]} style={{ flexDirection: "row", gap: 4 }}>
      {row.map((id) => <Pressable key={id} accessibilityRole="tab" accessibilityState={{ selected: page === id, disabled }}
        aria-selected={page === id} disabled={disabled} onPress={() => select(id)}
        style={({ pressed }) => ({
          flex: 1, alignItems: "center", justifyContent: "center", minHeight: compact ? 40 : 36, padding: 6, borderRadius: 7,
          backgroundColor: page === id ? colors.surface0 : undefined, opacity: pressed ? 0.65 : 1,
          borderWidth: 1, borderColor: page === id ? colors.border : colors.surface2,
        })}>
        <Text style={{ color: page === id ? colors.foreground : colors.foregroundMuted, textAlign: "center",
          fontSize: font(theme, "sm"), fontWeight: page === id ? "600" : "400" }}>{labels[id]}</Text>
      </Pressable>)}
    </View>)}
  </View>;
}

export function MemorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const paseo = usePaseo();
  const getStatus = useRpc(memoryStatus);
  const search = useRpc(memorySearch);
  const edit = useRpc(memoryEdit);
  const remove = useRpc(memoryDelete);
  const pin = useRpc(memoryPin);
  const create = useRpc(memoryCreate);
  const settings = useSettings(preferences);
  const language: Language = settings.status === "ready" && settings.values.english ? "en" : "ko";
  const [narrow, setNarrow] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [statusError, setStatusError] = useState<string>();
  const [directory, setDirectory] = useState<Directory>({ hosts: [], projects: [], workspaces: [] });
  const [page, setPage] = useState<Page>("rules");
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<Kind>("auto");
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState("");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>();
  const [result, setResult] = useState<SearchResult>();
  const [listError, setListError] = useState<string>();
  const [editing, setEditing] = useState<{ key: string; text: string; overlap?: StyleOverlap; changed?: boolean }>();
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
  useEffect(() => { void refreshStatus(); }, [refreshStatus]);
  useEffect(() => {
    if (page !== "memories" && page !== "recaps") return;
    if (page === "memories") void refreshList(kindRef.current, appliedRef.current, scopeRef.current);
    void loadDirectory();
  }, [page, refreshList, loadDirectory]);

  function scopeLabel(scope: { kind: string; id: string }) {
    const targets = scope.kind === "host" ? directory.hosts : scope.kind === "project" ? directory.projects : scope.kind === "workspace" ? directory.workspaces : [];
    const name = targets.find((target) => target.id === scope.id)?.name;
    return name ? `${named(t.scopes, scope.kind)} · ${name} (${scope.id})` : `${named(t.scopes, scope.kind)} · ${scope.id}`;
  }
  function reload() {
    setEditing(undefined);
    setDeleting(undefined);
    void refreshStatus();
    if (page === "memories") void refreshList(kindRef.current, appliedRef.current, scopeRef.current);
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
        const edited = await edit(target.kind === "auto"
          ? { ...target, text: action.text, overlapToken: action.overlapToken }
          : { ...target, text: action.text });
        if (edited.status === "overlap") {
          if (!edited.overlap) { setNotice({ kind: "outcome", status: "conflict" }); reload(); return; }
          setDeleting(undefined);
          setEditing({ key: memoryKey(generation, item), text: action.text, overlap: edited.overlap, changed: Boolean(action.overlapToken) });
          return;
        }
        outcome = edited.unpinned ? "updatedUnpinned" : edited.status;
        if (outcome === "updated" && item.kind === "auto" && action.text === item.text) outcome = "restored";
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

  const compact = layout.compact || narrow;
  const banner = (value: Notice) => <Banner theme={theme} tone={value.kind === "error" ? "danger" : successOutcomes.has(value.status) ? "success" : "warning"} text={describe(value)} />;

  const gap = compact ? 16 : 20;
  const connection = status?.connected ? t.status.connected : status?.lastError ? t.status.failed : t.status.unset;
  const tone = status?.connected ? theme.colors.statusSuccess : status?.lastError ? theme.colors.statusDanger : theme.colors.statusWarning;
  return <ScrollView style={{ backgroundColor: theme.colors.surface0 }} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ padding: compact ? 12 : 20, gap, maxWidth: 880, width: "100%", alignSelf: "center" }}>
    <View style={{ gap: 12 }} onLayout={({ nativeEvent }) => setNarrow(nativeEvent.layout.width < 480)}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <Row>
          <Text accessibilityRole="header" style={{ color, fontWeight: "600", fontSize: font(theme, "lg") }}>{t.sections.title}</Text>
          {status && <Row>
            <View style={{ height: 7, width: 7, borderRadius: 4, backgroundColor: tone }} />
            <Text style={{ color: muted, fontSize: font(theme, "sm") }}>DB {connection}</Text>
          </Row>}
        </Row>
        <Segmented<Language> theme={theme} disabled={settings.status !== "ready" || settings.saving}
          value={settings.status === "ready" ? language : undefined} options={[{ value: "ko", label: "한국어" }, { value: "en", label: "English" }]}
          onChange={(next) => { if (settings.status === "ready" && next !== language) void settings.save({ ...settings.values, english: next === "en" }, settings.revision); }} />
      </View>
      <SettingsFeedback theme={theme} settings={settings} />
      <SettingsTabs theme={theme} compact={compact} page={page} disabled={busy} labels={t.pages} select={setPage} />
      {page !== "agents" && statusError && <Banner theme={theme} tone="danger" text={t.status.loadFailed(statusError)} />}
      {page !== "agents" && !status && !statusError && <Text style={{ color: muted }}>{t.status.loading}</Text>}
      {status && !status.connected && (page === "memories" || page === "rules") && <Banner theme={theme} tone="warning" text={t.connect} />}
    </View>
    {page === "agents" && <AgentSettings theme={theme} compact={compact} settings={settings} />}
    {page === "recaps" && <RecapSettingsSection theme={theme} compact={compact} language={language}
      connected={Boolean(status?.connected)}
      projectNames={Object.fromEntries(directory.projects.map((item) => [item.id, item.name]))}
      workspaceNames={Object.fromEntries(directory.workspaces.map((item) => [item.id, item.name]))} />}
    <View style={{ display: page === "rules" ? "flex" : "none", gap }}>
      <Section theme={theme} title={t.sections.automatic}>
        <DatabaseSettings theme={theme} layout={{ ...layout, compact }} section="automatic" language={language} onChanged={() => void refreshStatus()} />
      </Section>
      {status && !status.autoMemory.learn && <Banner theme={theme} tone="warning" text={t.paused} />}
      <StyleRuleEditor theme={theme} compact={compact} language={language} />
      <Section theme={theme} title={t.sections.chat}>
        <ChatEditsSwitch theme={theme} compact={compact} language={language} />
      </Section>
    </View>
    {page === "connection" && <>
      <Section theme={theme} title={t.sections.database}>
        <DatabaseSettings theme={theme} layout={{ ...layout, compact }} section="connection" language={language} initialPath={status?.configuredPath ?? undefined} onChanged={reload} />
      </Section>
      {status && <Section theme={theme} title={t.sections.general}
        trailing={<ActionButton theme={theme} variant="subtle" size="sm" label={t.buttons.refresh} onPress={() => void refreshStatus()} />}>
        <StatusDetails theme={theme} compact={compact} status={status} t={t.status} selections={t.selections} />
      </Section>}
    </>}
    {page === "memories" && status?.connected && <>
    <Row>
      <ActionButton theme={theme} size="sm" label={adding ? t.buttons.cancel : t.sections.create} disabled={busy} onPress={() => { setAdding(!adding); setCreateNotice(undefined); }} />
      <ActionButton theme={theme} variant="subtle" size="sm" label={t.buttons.refresh} disabled={busy} onPress={() => { reload(); void loadDirectory(); }} />
    </Row>
    {adding && <Section theme={theme} title={t.sections.create}>
      <SettingRow key="scope" theme={theme} compact={compact} title={t.createForm.scope}
        control={<Segmented<ScopeKind> theme={theme} value={createScope} disabled={busy} options={scopeKinds.map((scopeKind) => ({ value: scopeKind, label: named(t.scopes, scopeKind) }))}
          onChange={(scopeKind) => { setCreateScope(scopeKind); setCreateTarget(undefined); if (scopeKind !== "host") setCreatePin(false); }} />} />
      {createTargets && <SettingRow key="target" theme={theme} compact={compact} title={t.createForm.target}>
        <TargetChips theme={theme} targets={createTargets} selected={createTarget} empty={t.createForm.noTargets} onSelect={setCreateTarget} />
      </SettingRow>}
      <SettingRow key="content" theme={theme} compact={compact} title={t.createForm.content}>
        {!createReady && <Text style={{ color: muted, fontSize: 13 }}>{t.createForm.disabled}</Text>}
        <Field theme={theme} value={createText} onChangeText={setCreateText} editable={!busy} multiline placeholder={t.createForm.placeholder} />
        <Text style={{ color: createLength > 800 ? theme.colors.statusDanger : muted, fontSize: 13 }}>{t.createForm.length(createLength)}</Text>
      </SettingRow>
      {createScope === "host" && <SwitchRow key="pin" theme={theme} compact={compact} title={t.createForm.pin} description={t.createForm.pinHint} value={createPin} disabled={busy} onToggle={() => setCreatePin(!createPin)} />}
      <SettingRow key="submit" theme={theme} compact={compact}>
        <Row><ActionButton theme={theme} variant="primary" size="md" label={t.buttons.add} disabled={!createReady || busy || !createLength || createLength > 800 || (createScope !== "host" && !createTarget)} onPress={() => void submitCreate()} /></Row>
        {createNotice && banner(createNotice)}
      </SettingRow>
    </Section>}
    <MemoryCleanupSection theme={theme} compact={compact} language={language} projects={directory.projects} workspaces={directory.workspaces} onChanged={reload} />
    <Section theme={theme} title={t.sections.manage}>
      <SettingRow key="kind" theme={theme} compact={compact} title={t.manage.kind}
        control={<Segmented<Kind> theme={theme} value={kind} disabled={busy} onChange={switchKind}
          options={([ "style", "auto", "approved" ] as const).map((value) => ({ value, label: t.buttons[value] }))} />} />
      <SettingRow key="scope" theme={theme} compact={compact} title={t.manage.scope}
        control={<Segmented<"all" | ScopeKind> theme={theme} value={scopeFilter?.kind ?? "all"}
          options={[{ value: "all", label: t.buttons.all }, ...scopeKinds.map((scopeKind) => ({ value: scopeKind, label: named(t.scopes, scopeKind) }))]}
          onChange={(scopeKind) => changeScope(scopeKind === "all" ? undefined : { kind: scopeKind })} />} />
      {scopeFilter && filterTargets && <SettingRow key="target" theme={theme} compact={compact} title={t.manage.target}>
        <TargetChips theme={theme} targets={filterTargets} selected={scopeFilter.id} empty={t.createForm.noTargets} onSelect={(id) => changeScope({ kind: scopeFilter.kind, id })} />
      </SettingRow>}
      <SettingRow key="search" theme={theme} compact={compact} title={t.manage.search}>
        <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
          <Field theme={theme} value={query} maxLength={200} accessibilityLabel={t.manage.search} onChangeText={setQuery} onSubmitEditing={submitSearch} placeholder={t.searchPlaceholder} style={{ flex: compact ? undefined : 1 }} />
          <ActionButton theme={theme} variant="secondary" size="md" label={t.buttons.search} onPress={submitSearch} />
        </View>
        {notice && banner(notice)}
        {listError && <Banner theme={theme} tone="danger" text={t.listFailed(listError)} />}
        {!result && !listError && <Text style={{ color: muted, fontSize: 13 }}>{t.listLoading}</Text>}
        {result && <Text style={{ color: muted, fontSize: 13 }}>{t.summary(result.total, result.memories.length, result.truncated)}</Text>}
        {result?.memories.some((item) => item.kind === "auto" && item.latestEnding !== undefined)
          ? <Text style={{ color: muted, fontSize: font(theme, "sm") }}>{t.endingHint}</Text>
          : kind === "style" && result && <Text style={{ color: muted, fontSize: font(theme, "sm") }}>
            {!result.total && !applied && !scopeFilter ? t.empty : t.styleHint}
          </Text>}
      </SettingRow>
      {result?.memories.map((item) => {
        const key = memoryKey(result.generation, item);
        if (item.kind === "auto" && editing?.key === key && editing.overlap) {
          const { text, overlap, changed } = editing;
          return <SettingRow key={key} theme={theme} compact={compact}>
            <Row><Badge theme={theme} singleLine label={scopeLabel(item.scope)} /></Row>
            <StyleComparison theme={theme} language={language} compact={compact} busy={busy}
              overlap={overlap} changed={changed} text={text} scope={item.scope.kind}
              onKeep={() => { setEditing(undefined); setNotice(undefined); }}
              onUse={() => void change(item, { type: "edit", text, overlapToken: overlap.token })}
              editLabel={t.buttons.edit} onEdit={() => setEditing({ key, text })} />
          </SettingRow>;
        }
        const draft = editing?.key === key ? editing.text : undefined;
        const pinned = item.kind === "approved" && item.pinned;
        return <SettingRow key={key} theme={theme} compact={compact}>
          <Row>
            <Badge theme={theme} singleLine label={scopeLabel(item.scope)} />
            {item.kind === "auto" && <Badge theme={theme} label={named(t.categories, item.category)} />}
            {item.kind === "auto" && item.latestEnding !== undefined &&
              <Badge theme={theme} tone={item.latestEnding ? "accent" : undefined} label={item.latestEnding ? t.latestEnding : t.oldEnding} />}
            {item.kind === "auto" && item.previousStyle && <Badge theme={theme} label={t.previousStyle} />}
            {pinned && <Badge theme={theme} tone="accent" label={t.badges.pinned} />}
            {item.kind === "approved" && item.startup && <Badge theme={theme} label={t.badges.startup} />}
            {item.kind === "approved" && item.created && <Badge theme={theme} label={t.badges.created} />}
            {item.kind === "approved" && item.edited && <Badge theme={theme} label={t.badges.edited} />}
            {item.kind === "auto" && item.edited && <Badge theme={theme} label={t.badges.manual} />}
          </Row>
          {draft === undefined
            ? <Text style={{ color, fontSize: 14, lineHeight: 20 }}>{item.text}</Text>
            : <Field theme={theme} value={draft} accessibilityLabel={t.buttons.edit} onChangeText={(text) => setEditing({ key, text })} editable={!busy} multiline={item.kind === "approved"} />}
          {draft !== undefined && item.kind === "auto" && <Text style={{ color: draft.length > 320 ? theme.colors.statusDanger : muted, fontSize: font(theme, "sm") }}>{draft.length}/320</Text>}
          <Row>
            {draft !== undefined ? <>
              <ActionButton theme={theme} variant="primary" size="sm" label={t.buttons.save}
                disabled={busy || !draft.trim() || draft === item.text || (item.kind === "auto" && draft.length > 320)} onPress={() => void change(item, { type: "edit", text: draft })} />
              <ActionButton theme={theme} variant="subtle" size="sm" label={t.buttons.cancel} disabled={busy} onPress={() => setEditing(undefined)} />
            </> : deleting === key ? <>
              <ActionButton theme={theme} variant="danger" size="sm" label={t.buttons.confirmDelete} disabled={busy} onPress={() => void change(item, { type: "delete" })} />
              <ActionButton theme={theme} variant="subtle" size="sm" label={t.buttons.cancel} disabled={busy} onPress={() => setDeleting(undefined)} />
            </> : <>
              {item.kind === "auto" && (item.latestEnding === false || item.previousStyle) &&
                <ActionButton theme={theme} size="sm" label={t.restoreStyle} disabled={busy} onPress={() => void change(item, { type: "edit", text: item.text })} />}
              <ActionButton theme={theme} variant="secondary" size="sm" label={t.buttons.edit} disabled={busy} onPress={() => { setDeleting(undefined); setEditing({ key, text: item.text }); }} />
              <ActionButton theme={theme} variant="danger" size="sm" label={t.buttons.remove} disabled={busy} onPress={() => { setEditing(undefined); setDeleting(key); }} />
              {pinned && <ActionButton theme={theme} variant="subtle" size="sm" label={t.buttons.unpin} disabled={busy} onPress={() => void change(item, { type: "pin", pinned: false })} />}
              {item.kind === "approved" && !item.pinned && item.pinnable && <ActionButton theme={theme} variant="secondary" size="sm" label={t.buttons.pin} disabled={busy} onPress={() => void change(item, { type: "pin", pinned: true })} />}
            </>}
          </Row>
        </SettingRow>;
      })}
    </Section>
    </>}
    {page === "connection" && <Section theme={theme} title={t.sections.guide}>
      <SettingRow theme={theme} compact={compact}>
        <KeyValueList theme={theme} compact={compact} items={guideKeys.map((key) => ({ key, label: t.guide[key].label, value: t.guide[key].text }))} />
      </SettingRow>
    </Section>}
  </ScrollView>;
}
