import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text } from "react-native";
import type { z } from "zod";
import { memoryCleanup, memoryCleanupList, type MemoryCleanupState } from "../shared/contracts.ts";
import { ActionButton, Banner, Row, Section, Segmented, SettingRow, SwitchRow } from "./controls.tsx";
import { MemoryChangeCard, useManagementSettings, type Notice } from "./memory-change.tsx";
import type { Language } from "./memory.tsx";
import { OptionPicker } from "./option-picker.tsx";

type ScopeKind = "host" | "project" | "workspace";
type Target = { id: string; name: string };
type Waiting = z.output<typeof memoryCleanupList.output>;
type Done = Extract<MemoryCleanupState, { state: "done" }>;

const POLL_MS = 1_000;

const ko = {
  title: "기억 정리 (Opt-in)",
  enabled: "기억 정리 사용",
  enabledHint: "직접 시작할 때만 실행합니다. AI 실행용 프로젝트를 선택하면 고른 범위의 기억 원문이 ‘작업 요약’ 탭에서 지정한 구독제 CLI로 전송되고 구독 사용량이 소모됩니다. 제안은 하나씩 확인해야 적용됩니다.",
  loading: "기억 정리 설정을 불러오는 중입니다.", failed: "기억 정리 설정을 처리하지 못했습니다.",
  scope: "정리할 범위", target: "대상", noTargets: "선택할 대상이 없습니다.",
  scopes: { host: "호스트", project: "프로젝트", workspace: "워크스페이스" } satisfies Record<ScopeKind, string>,
  helper: "AI 실행용 프로젝트",
  helperHint: "중복되거나 서로 어긋나는 기억을 AI로 찾습니다. ‘선택 안 함’이면 외부로 보내지 않고 90일 넘게 쓰지 않은 기억만 찾습니다.",
  noHelper: "선택 안 함 (로컬 미사용 정리만)",
  picker: { placeholder: "선택해 주세요", search: "이름 또는 ID 검색", noMatch: "검색 결과가 없습니다.", close: "닫기" },
  start: "정리 시작", cancel: "취소", refresh: "새로고침", running: "기억을 살펴보는 중입니다…",
  done: (decay: number, ai: number) => `새 제안 ${decay + ai}개 (미사용 ${decay}개 · 중복·모순 ${ai}개)`,
  excluded: (counts: Done["excluded"]) => `제외: 소유 호스트 불명 ${counts.unowned}개 · 민감정보 또는 320자 초과 ${counts.sensitive}개 · 스타일·절차 ${counts.unsupported}개 · 분량 초과 ${counts.overBudget}개`,
  aiError: (detail: string) => `AI 정리를 마치지 못했습니다: ${detail}`,
  cleanupError: (detail: string) => `임시 작업 정리를 마치지 못했습니다: ${detail}`,
  error: (detail: string) => `기억 정리를 완료하지 못했습니다: ${detail}`,
  waiting: (total: number, shown: number) => total ? `이 범위에서 확인을 기다리는 제안 ${total}개${total > shown ? ` · 최근 ${shown}개만 표시합니다.` : ""}` : "이 범위에는 확인을 기다리는 제안이 없습니다.",
  others: (list: string) => `다른 범위에서 기다리는 제안: ${list}`,
  count: (label: string, count: number) => `${label} ${count}개`,
};
const en: typeof ko = {
  title: "Memory cleanup (Opt-in)",
  enabled: "Enable memory cleanup",
  enabledHint: "Runs only when you start it. If you choose a project for AI, the text of memories in the selected scope is sent to the subscription CLI set in Recaps and uses your subscription quota. Each suggestion needs your confirmation.",
  loading: "Loading memory cleanup settings.", failed: "Memory cleanup settings could not be processed.",
  scope: "Scope to clean up", target: "Target", noTargets: "No targets are available.",
  scopes: { host: "Host", project: "Project", workspace: "Workspace" },
  helper: "Project for AI",
  helperHint: "AI looks for duplicate or conflicting memories. With None, nothing is sent out and only memories unused for over 90 days are found.",
  noHelper: "None (local check for unused memories only)",
  picker: { placeholder: "Select an option", search: "Search name or ID", noMatch: "No matching options.", close: "Close" },
  start: "Start cleanup", cancel: "Cancel", refresh: "Refresh", running: "Reviewing memories…",
  done: (decay, ai) => `${decay + ai} new suggestions (${decay} unused · ${ai} duplicate or conflicting)`,
  excluded: (counts) => `Excluded: ${counts.unowned} with an unknown host · ${counts.sensitive} sensitive or over 320 characters · ${counts.unsupported} styles or procedures · ${counts.overBudget} over the size limit`,
  aiError: (detail) => `The AI review did not finish: ${detail}`,
  cleanupError: (detail) => `Temporary work was not fully cleaned up: ${detail}`,
  error: (detail) => `Memory cleanup could not be completed: ${detail}`,
  waiting: (total, shown) => total ? `${total} suggestions to review in this scope${total > shown ? ` · showing the ${shown} most recent.` : ""}` : "No suggestions to review in this scope.",
  others: (list) => `Waiting in other scopes: ${list}`,
  count: (label, count) => `${label} (${count})`,
};

type Props = Pick<PluginHostProps, "theme"> & { compact: boolean; language: Language; projects: Target[]; workspaces: Target[]; onChanged: () => void };

export function MemoryCleanupSection({ theme, compact, language, projects, workspaces, onChanged }: Props) {
  const run = useRpc(memoryCleanup);
  const list = useRpc(memoryCleanupList);
  const { values, failed, saving, toggle } = useManagementSettings();
  const t = language === "en" ? en : ko;
  const muted = theme.colors.foregroundMuted;
  const [scope, setScope] = useState<ScopeKind>("host");
  const [targetId, setTargetId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [job, setJob] = useState<MemoryCleanupState>({ state: "idle" });
  const [waiting, setWaiting] = useState<Waiting>();
  const [error, setError] = useState<string>();
  const [starting, setStarting] = useState(false);
  const [handled, setHandled] = useState<Notice>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(0);
  const latestList = useRef(0);
  const enabled = Boolean(values?.cleanup);
  const missingTarget = scope !== "host" && !targetId;
  const chosen = `${scope}:${targetId}`;
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;

  const refresh = useCallback(async () => {
    const current = ++latestList.current;
    try {
      const next = await list({ scope: scope === "host" || !targetId ? { kind: "host" } : { kind: scope, id: targetId } });
      if (current !== latestList.current) return;
      // Until a target is chosen, show no cards but still count what waits elsewhere, including on the host.
      setWaiting(!missingTarget ? next : { ...next, total: 0, requestIds: [],
        others: [...(next.total ? [{ scope: { kind: "host", id: "" }, count: next.total }] : []), ...next.others] });
    } catch (e) { if (current === latestList.current) setError(String(e)); }
  }, [list, missingTarget, scope, targetId]);
  // The job runs on the host, so leaving this screen neither stops nor loses it.
  const follow = useCallback(async (request: Promise<MemoryCleanupState>) => {
    const current = ++latest.current;
    clearTimeout(timer.current);
    try {
      const next = await request;
      if (current !== latest.current) return;
      setJob(next);
      setError(undefined);
      if (next.state === "running") timer.current = setTimeout(() => { void follow(run({ action: "status" })); }, POLL_MS);
      else await refresh();
    } catch (e) { if (current === latest.current) { setJob({ state: "idle" }); setError(String(e)); } }
  }, [refresh, run]);
  useEffect(() => {
    if (enabled) void follow(run({ action: "status" }));
    return () => { latest.current++; latestList.current++; clearTimeout(timer.current); };
  }, [enabled, follow, run]);

  const targets = scope === "project" ? projects : scope === "workspace" ? workspaces : undefined;
  const running = job.state === "running";
  async function start() {
    const generation = waiting?.generation;
    if (!generation || running || starting) return;
    setStarting(true);
    setHandled(undefined);
    await follow(run({
      action: "start", generation, language, scope: scope === "host" ? { kind: scope } : { kind: scope, id: targetId },
      helper: projectId ? { projectId } : null,
    }));
    setStarting(false);
  }

  function choose(nextScope: ScopeKind, nextTarget: string) {
    if (nextScope === scope && nextTarget === targetId) return;
    setScope(nextScope);
    setTargetId(nextTarget);
    setWaiting(undefined);
    setHandled(undefined);
  }
  const names = Object.fromEntries([...projects, ...workspaces].flatMap(({ id, name }) => name ? [[id, name]] : []));
  const others = waiting?.others.map(({ scope: { kind, id }, count }) => {
    const label = t.scopes[kind as ScopeKind] ?? kind;
    return t.count(kind === "host" ? label : `${label} · ${names[id] ?? id}`, count);
  }).join(", ");

  return <>
    <Section theme={theme} title={t.title}
      trailing={enabled ? <ActionButton theme={theme} variant="subtle" size="sm" label={t.refresh} onPress={() => void refresh()} /> : undefined}>
      {values ? <SwitchRow key="enabled" theme={theme} compact={compact} title={t.enabled} description={t.enabledHint} value={values.cleanup} disabled={saving} onToggle={() => void toggle("cleanup")} />
        : !failed && <SettingRow key="loading" theme={theme} compact={compact} description={t.loading} />}
      {failed && <SettingRow key="failed" theme={theme} compact={compact}><Banner theme={theme} tone="danger" text={t.failed} /></SettingRow>}
      {enabled && <SettingRow key="scope" theme={theme} compact={compact} title={t.scope}
        control={<Segmented<ScopeKind> theme={theme} value={scope} disabled={running} options={(["host", "project", "workspace"] as const).map((value) => ({ value, label: t.scopes[value] }))}
          onChange={(value) => { if (value !== scope) choose(value, ""); }} />} />}
      {enabled && targets && <SettingRow key="target" theme={theme} compact={compact} title={t.target}>
        {targets.length ? <OptionPicker theme={theme} title={t.target} labels={t.picker} value={targetId} disabled={running} onSelect={(id) => choose(scope, id)}
          options={targets.map(({ id, name }) => ({ value: id, label: name || id, description: name ? id : undefined }))} />
          : <Text style={{ color: muted, fontSize: 13 }}>{t.noTargets}</Text>}
      </SettingRow>}
      {enabled && <SettingRow key="helper" theme={theme} compact={compact} title={t.helper} description={t.helperHint}>
        <OptionPicker theme={theme} title={t.helper} labels={t.picker} value={projectId} disabled={running} onSelect={setProjectId}
          options={[{ value: "", label: t.noHelper }, ...projects.map(({ id, name }) => ({ value: id, label: name || id, description: name ? id : undefined }))]} />
      </SettingRow>}
      {enabled && <SettingRow key="run" theme={theme} compact={compact}>
        <Row>
          <ActionButton theme={theme} variant="primary" size="sm" label={t.start} disabled={running || starting || !waiting?.generation || Boolean(targets && !targetId)} onPress={() => void start()} />
          {running && <ActionButton theme={theme} variant="subtle" size="sm" label={t.cancel} onPress={() => void follow(run({ action: "cancel", jobId: job.jobId }))} />}
        </Row>
        {running && <Text style={{ color: muted, fontSize: 13 }}>{t.running}</Text>}
        {job.state === "done" && <>
          <Banner theme={theme} tone="success" text={t.done(job.decay, job.ai)} />
          <Text style={{ color: muted, fontSize: 13 }}>{t.excluded(job.excluded)}</Text>
          {job.aiError && <Banner theme={theme} tone="warning" text={t.aiError(job.aiError)} />}
          {job.cleanupError && <Banner theme={theme} tone="warning" text={t.cleanupError(job.cleanupError)} />}
        </>}
        {(error || job.state === "error") && <Banner theme={theme} tone="danger" text={t.error(job.state === "error" ? job.error : error!)} />}
        {handled && <Banner theme={theme} tone={handled.tone} text={handled.text} />}
        {waiting && !missingTarget && <Text style={{ color: muted, fontSize: 13 }}>{t.waiting(waiting.total, waiting.requestIds.length)}</Text>}
        {others ? <Text style={{ color: muted, fontSize: 13 }}>{t.others(others)}</Text> : undefined}
      </SettingRow>}
    </Section>
    {enabled && waiting?.requestIds.map((requestId) => <MemoryChangeCard key={requestId} theme={theme} compact={compact} requestId={requestId} names={names}
      onChanged={(result) => {
        // The answer belongs to the scope this card was listed for, which may no longer be the chosen one.
        if (chosenRef.current !== chosen) return;
        setHandled(result);
        void refresh();
        onChanged();
      }} />)}
  </>;
}
