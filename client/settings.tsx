import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { z } from "zod";
import { memoryDelete, memoryEdit, memorySearch, memoryStatus } from "../shared/contracts.ts";
import { DatabaseSettings } from "./memory.tsx";

type Theme = PluginSurfaceProps["theme"];
type Status = z.output<typeof memoryStatus.output>;
type SearchResult = z.output<typeof memorySearch.output>;
type Managed = SearchResult["memories"][number];
type Kind = Managed["kind"];

const guide = [
  "저장: 승인 기억과 자동 기억은 지정한 SQLite DB 파일에 기억마다 한 행(memories, auto_memories)으로 저장됩니다. 승인 기록은 confirmations에 따로 남습니다.",
  "검색: 검색어를 공백으로 나눈 단어가 모두 들어 있는 기억만 찾습니다(AND). 3자 이상 단어는 FTS5 trigram 색인으로, 2자 이하 단어는 부분 문자열 비교로 찾습니다. 자동 기억은 NFKC·소문자·공백 정규화 후 비교합니다.",
  "동시성: DB는 WAL 모드로 열리며(-wal, -shm 파일 생성) 다른 연결이 잠그고 있으면 busy_timeout 3000ms까지 기다립니다.",
  "시작 지침: 새 대화형 세션이 만들어질 때 같은 호스트 범위에서 네이티브 질문으로 승인된 기억을 최신 5건까지 시작 지침에 넣습니다. 이 내용은 권한을 부여하지 않으며 현재 사용자·프로젝트 지침이 우선합니다.",
  "자동 학습·재사용: Claude Code, Codex, OMP, Antigravity의 최상위 대화형 세션에서만 동작합니다. 백그라운드·내부·하위·예약 세션과 smem-auto=off 레이블 세션은 제외됩니다. 자동 학습은 '앞으로', 'For future work,' 같은 명시적인 지속 지시와 같은 턴에서 테스트 성공이 확인된 절차만 저장합니다. 자동 재사용은 현재 프로젝트(없으면 워크스페이스)와 같은 호스트의 공통 기억에서 최대 5건을 찾습니다.",
  "편집: 승인 기억을 편집하면 출처가 settings-edit로 바뀌어 시작 지침 대상에서 빠지고, memory_lookup으로는 계속 조회됩니다. 자동 기억 편집은 자동 학습과 같은 안전 조건(safeText)을 통과해야 하며 출처가 settings-edit로 구분됩니다. 원래 출처는 original에 보존됩니다.",
  "삭제: 선택한 기억 행만 삭제하고 confirmations 기록은 보존하므로 같은 승인이 다시 처리되어도 기억이 되살아나지 않습니다. 이미 실행 중인 세션에 전달된 시작 지침이나 조회 결과는 즉시 회수되지 않습니다. 삭제한 자동 기억은 같은 지시가 다시 나오면 다시 학습될 수 있습니다.",
  "편집과 삭제는 이 설정 화면에서만 할 수 있으며 AI 도구에는 제공되지 않습니다.",
];

const outcomes: Record<string, string> = {
  updated: "수정했습니다.",
  deleted: "삭제했습니다.",
  conflict: "목록을 불러온 뒤 기억이 바뀌었거나 DB가 교체되었습니다. 목록을 새로 불러왔으니 다시 확인해 주세요.",
  not_found: "대상 기억을 찾을 수 없습니다. 이미 삭제되었을 수 있습니다.",
  duplicate: "같은 범위에 같은 내용의 자동 기억이 이미 있습니다.",
  invalid: "자동 기억 안전 조건(safeText)을 통과하지 못했습니다. 320자 이하 한 줄로, 경로·URL·이메일·비밀 정보·일회성 표현 없이 입력해 주세요.",
};

const scopeNames: Record<string, string> = { host: "호스트", project: "프로젝트", workspace: "워크스페이스" };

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

function Line({ theme, label, value, color }: { theme: Theme; label: string; value: string; color?: string }) {
  return <Text style={{ color: theme.colors.foregroundMuted }}>{label}: <Text style={{ color: color ?? theme.colors.foreground }}>{value}</Text></Text>;
}

function StatusDetails({ theme, status }: { theme: Theme; status: Status }) {
  const connection = status.connected ? "연결됨" : status.lastError ? "재연결 오류" : "미설정";
  const tone = status.connected ? theme.colors.statusSuccess : status.lastError ? theme.colors.statusDanger : theme.colors.statusWarning;
  const wal = status.journalMode === null ? "-" : status.journalMode.toLowerCase() === "wal" ? "WAL" : `${status.journalMode} (WAL 아님)`;
  const counted = (count: number | null) => count === null ? "미생성" : `${count}건`;
  return <>
    <Line theme={theme} label="연결 상태" value={connection} color={tone} />
    {status.lastError && <Line theme={theme} label="오류" value={status.lastError} color={theme.colors.statusDanger} />}
    <Line theme={theme} label="설정 경로" value={status.configuredPath ?? "없음"} />
    <Line theme={theme} label="연결 경로" value={status.connectedPath ?? "없음"} />
    <Line theme={theme} label="저널 모드" value={wal} />
    <Line theme={theme} label="busy_timeout" value={`${status.busyTimeoutMs}ms`} />
    <Line theme={theme} label="FTS5 검색 색인" value={status.connected ? status.ftsReady ? "준비됨" : "없음" : "-"} />
    {status.counts && <>
      <Line theme={theme} label="승인 기억" value={`${status.counts.approved}건`} />
      <Line theme={theme} label="시작 지침 주입 대상" value={`${status.counts.startup}건 (호스트별 최신 5건까지 주입)`} />
      <Line theme={theme} label="자동 기억" value={`${status.counts.auto}건`} />
    </>}
    {status.weekly && <>
      <Line theme={theme} label="주간 스캔" value={counted(status.weekly.runs)} />
      <Line theme={theme} label="주간 기억" value={counted(status.weekly.memories)} />
      {status.weekly.latest && <Line theme={theme} label="최근 주간 스캔" value={`${status.weekly.latest.week} (${status.weekly.latest.selection})`} />}
    </>}
    <Line theme={theme} label="자동 학습" value={status.autoMemory.learn ? "켜짐" : "꺼짐"} />
    <Line theme={theme} label="자동 재사용" value={status.autoMemory.use ? "켜짐" : "꺼짐"} />
  </>;
}

export function MemorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const getStatus = useRpc(memoryStatus);
  const search = useRpc(memorySearch);
  const edit = useRpc(memoryEdit);
  const remove = useRpc(memoryDelete);
  const [status, setStatus] = useState<Status>();
  const [statusError, setStatusError] = useState<string>();
  const [kind, setKind] = useState<Kind>("approved");
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState("");
  const [result, setResult] = useState<SearchResult>();
  const [listError, setListError] = useState<string>();
  const [editing, setEditing] = useState<{ key: string; text: string }>();
  const [deleting, setDeleting] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const statusRequest = useRef(0);
  const listRequest = useRef(0);
  const kindRef = useRef(kind);
  const appliedRef = useRef(applied);
  kindRef.current = kind;
  appliedRef.current = applied;
  const color = theme.colors.foreground;
  const muted = theme.colors.foregroundMuted;

  const refreshStatus = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const next = await getStatus({});
      if (request === statusRequest.current) { setStatus(next); setStatusError(undefined); }
    } catch (e) { if (request === statusRequest.current) setStatusError(String(e)); }
  }, [getStatus]);
  const refreshList = useCallback(async (nextKind: Kind, nextQuery: string) => {
    const request = ++listRequest.current;
    try {
      const next = await search({ kind: nextKind, query: nextQuery });
      if (request === listRequest.current) { setResult(next); setListError(undefined); setEditing(undefined); setDeleting(undefined); }
    } catch (e) { if (request === listRequest.current) { setResult(undefined); setListError(String(e)); } }
  }, [search]);
  useEffect(() => { void refreshStatus(); void refreshList("approved", ""); }, [refreshStatus, refreshList]);

  function reload() {
    setEditing(undefined);
    setDeleting(undefined);
    void refreshStatus();
    void refreshList(kindRef.current, appliedRef.current);
  }
  function switchKind(next: Kind) {
    if (next === kind) return;
    kindRef.current = next;
    setKind(next);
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
  async function change(item: Managed, text?: string) {
    if (!result || busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const { generation } = result;
      const target = item.kind === "approved"
        ? { kind: "approved" as const, generation, id: item.id, expectedText: item.text, expectedSourceHash: item.sourceHash }
        : { kind: "auto" as const, generation, rowid: item.rowid, hostId: item.hostId, scope: item.scope, expectedText: item.text, expectedSourceHash: item.sourceHash };
      const { status: outcome } = text === undefined ? await remove(target) : await edit({ ...target, text });
      setNotice(outcomes[outcome]);
      if (outcome !== "invalid" && outcome !== "duplicate") reload();
    } catch (e) { setNotice(`오류: ${String(e)}`); }
    finally { setBusy(false); }
  }

  return <ScrollView style={{ backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 16, gap: layout.compact ? 12 : 16 }}>
    <Section theme={theme} title="현재 동작 상태">
      {status && <StatusDetails theme={theme} status={status} />}
      {!status && !statusError && <Text style={{ color: muted }}>상태를 불러오는 중입니다.</Text>}
      {statusError && <Text style={{ color: theme.colors.statusDanger }}>상태를 불러오지 못했습니다: {statusError}</Text>}
      <View style={{ flexDirection: "row" }}><Button theme={theme} label="새로고침" onPress={() => void refreshStatus()} /></View>
    </Section>
    <Section theme={theme} title="DB 및 자동 메모리 설정">
      <DatabaseSettings theme={theme} layout={layout} initialPath={status?.configuredPath ?? undefined} onChanged={() => reload()} />
    </Section>
    <Section theme={theme} title="smem 동작 방식">
      {guide.map((line) => <Text key={line} style={{ color }}>{`• ${line}`}</Text>)}
    </Section>
    <Section theme={theme} title="기억 검색·편집·삭제">
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button theme={theme} label="승인 기억" selected={kind === "approved"} onPress={() => switchKind("approved")} />
        <Button theme={theme} label="자동 기억" selected={kind === "auto"} onPress={() => switchKind("auto")} />
      </View>
      <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 8 }}>
        <TextInput value={query} onChangeText={setQuery} onSubmitEditing={submitSearch} placeholder="검색어 (공백으로 나눈 단어를 모두 포함)" placeholderTextColor={muted}
          style={{ flex: layout.compact ? undefined : 1, color, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, padding: 8 }} />
        <Button theme={theme} label="검색" onPress={submitSearch} />
      </View>
      {notice && <Text style={{ color: theme.colors.statusWarning }}>{notice}</Text>}
      {listError && <Text style={{ color: theme.colors.statusDanger }}>목록을 불러오지 못했습니다: {listError}</Text>}
      {!result && !listError && <Text style={{ color: muted }}>목록을 불러오는 중입니다.</Text>}
      {result && <Text style={{ color: muted }}>
        {`일치 ${result.total}건${result.truncated ? ` 중 최신 ${result.memories.length}건만 표시합니다. 검색어로 범위를 좁혀 주세요.` : ""}`}
      </Text>}
      {result?.memories.map((item) => {
        const key = item.kind === "approved" ? `${result.generation}:approved:${item.id}:${item.sourceHash}` : `${result.generation}:auto:${item.rowid}:${item.sourceHash}`;
        const draft = editing?.key === key ? editing.text : undefined;
        return <View key={key} style={{ gap: 6, padding: 10, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, backgroundColor: theme.colors.surface0 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Badge theme={theme} label={`${scopeNames[item.scope.kind] ?? item.scope.kind} · ${item.scope.id}`} />
            {item.kind === "auto" && <Badge theme={theme} label={item.category === "procedure" ? "절차" : "선호"} />}
            {item.kind === "approved" && item.startup && <Badge theme={theme} label="시작 지침 대상" />}
            {item.kind === "approved" && item.edited && <Badge theme={theme} label="편집됨 · 시작 지침 제외" />}
            {item.kind === "auto" && item.edited && <Badge theme={theme} label="수동 편집됨" />}
          </View>
          {draft === undefined
            ? <Text style={{ color }}>{item.text}</Text>
            : <TextInput value={draft} onChangeText={(text) => setEditing({ key, text })} multiline={item.kind === "approved"}
              style={{ color, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6, padding: 8 }} />}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {draft !== undefined ? <>
              <Button theme={theme} label="저장" disabled={busy || !draft.trim()} onPress={() => void change(item, draft)} />
              <Button theme={theme} label="취소" disabled={busy} onPress={() => setEditing(undefined)} />
            </> : deleting === key ? <>
              <Button theme={theme} label="삭제 확인" disabled={busy} onPress={() => void change(item)} />
              <Button theme={theme} label="취소" disabled={busy} onPress={() => setDeleting(undefined)} />
            </> : <>
              <Button theme={theme} label="수정" disabled={busy} onPress={() => { setDeleting(undefined); setEditing({ key, text: item.text }); }} />
              <Button theme={theme} label="삭제" disabled={busy} onPress={() => { setEditing(undefined); setDeleting(key); }} />
            </>}
          </View>
        </View>;
      })}
    </Section>
  </ScrollView>;
}
