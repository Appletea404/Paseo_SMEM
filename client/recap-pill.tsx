import {
  type PluginComposerPillItemProps, type PluginComposerPillPopoverProps,
  useAgent, useRpc, useSettings, useSubscription,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { hasParent, preferences } from "../shared/agents.ts";
import {
  recapDraft, recapSave, recapSettingsChanged, recapSummarize,
  type RecapScope, type RecapSettings, type RecapSummarizeState,
} from "../shared/recaps.ts";
import { ActionButton, Badge, Banner, Field, font, Row } from "./controls.tsx";

const ko = {
  label: "요약 후 보관",
  heading: "작업 맥락 요약 및 보관",
  subtitle: "기존 장기기억과 분리된 프로젝트 작업 요약에 저장합니다. 요약 내용은 새 대화에 자동 주입되지 않으며 필요할 때만 검색됩니다. 설정에서 켠 경우에만 최근 제목이 새 대화에 표시됩니다.",
  loading: "대화에서 초안을 추출하는 중입니다…",
  titleLabel: "제목",
  titlePlaceholder: "작업 제목 (120자 이하)",
  summaryLabel: "작업 맥락 요약",
  summaryPlaceholder: "무엇을 작업했고 어떤 결정을 했는지 간단히 정리해 주세요 (1200자 이하)",
  filesLabel: "감지된 관련 파일",
  scopeProject: "이 프로젝트",
  scopeWorkspace: "이 워크스페이스",
  noDb: "먼저 Settings → DB·안내에서 SQLite DB를 열어 주세요.",
  saveAndArchive: "저장 후 보관",
  saveOnly: "요약만 저장",
  generateAi: "AI 요약 생성",
  generatingAi: "CLI로 요약 생성 중…",
  aiProjectOnly: "AI 요약 생성은 프로젝트에 속한 대화에서만 사용할 수 있습니다.",
  aiLost: "진행 중이던 AI 요약을 찾을 수 없습니다. 다시 생성해 주세요.",
  aiCleanupFailed: (detail: string) => `임시 작업 정리를 마치지 못했습니다: ${detail}`,
  aiDone: (provider: string, model: string) => `${provider}/${model}로 요약을 생성했습니다. 내용을 확인한 뒤 저장해 주세요.`,
  saving: "저장 중…",
  close: "닫기",
  cancel: "취소",
  retry: "다시 불러오기",
  saved: "작업 요약을 저장했습니다.",
  savedAndArchived: "작업 요약을 저장하고 이 대화를 보관했습니다.",
  savedArchiveFailed: "작업 요약은 저장했지만 대화 보관에 실패했습니다. 직접 보관해 주세요.",
  errors: {
    disabled: "설정에서 작업 요약 기능을 먼저 켜 주세요.",
    ineligible: "자식 대화나 백그라운드 대화는 작업 요약 대상이 아닙니다.",
    unavailable: "대화 정보나 DB를 불러오지 못했습니다.",
    invalid: "비밀정보, 토큰, 이메일, IP 또는 절대경로 없이 입력해 주세요.",
    conflict: "저장 대상이 변경되어 다시 확인했습니다. 저장 범위와 내용을 확인한 뒤 다시 저장해 주세요.",
    busy: "이 대화가 아직 실행 중이라 보관하지 않았습니다. 끝난 뒤 다시 시도하거나 ‘요약만 저장’을 선택해 주세요.",
    has_children: "연결된 자식 대화가 있어 보관하지 않았습니다. ‘요약만 저장’을 선택해 주세요.",
    failed: "작업을 완료하지 못했습니다. 잠시 후 다시 시도해 주세요.",
  },
};

const en: typeof ko = {
  label: "Recap & Archive",
  heading: "Session recap & archive",
  subtitle: "Saved separately from standing memories. Recap contents are never injected automatically and are only searched on demand. New conversations see recent titles only if you turn that on in Settings.",
  loading: "Extracting a draft from this conversation…",
  titleLabel: "Title",
  titlePlaceholder: "Session title (up to 120 characters)",
  summaryLabel: "Work context summary",
  summaryPlaceholder: "Briefly capture what changed, key decisions, and remaining work (up to 1200 characters)",
  filesLabel: "Detected files",
  scopeProject: "This project",
  scopeWorkspace: "This workspace",
  noDb: "Open a SQLite database in Settings → Setup & help first.",
  saveAndArchive: "Save & Archive",
  saveOnly: "Save only",
  generateAi: "Generate with AI",
  generatingAi: "Summarizing via CLI…",
  aiProjectOnly: "AI recaps are available only for conversations that belong to a project.",
  aiLost: "The running AI recap could not be found. Generate it again.",
  aiCleanupFailed: (detail) => `Temporary work was not fully cleaned up: ${detail}`,
  aiDone: (provider, model) => `Generated via ${provider}/${model}. Review and save below.`,
  saving: "Saving…",
  close: "Close",
  cancel: "Cancel",
  retry: "Retry",
  saved: "Session recap saved.",
  savedAndArchived: "Session recap saved and conversation archived.",
  savedArchiveFailed: "Recap saved, but archiving failed. You can archive the conversation manually.",
  errors: {
    disabled: "Enable Session recaps in Settings first.",
    ineligible: "Child or background conversations are excluded from session recaps.",
    unavailable: "Could not load conversation details or the database.",
    invalid: "Omit secrets, tokens, emails, IP addresses, and absolute paths.",
    conflict: "The save target changed and was refreshed. Check the scope and text, then save again.",
    busy: "This conversation is still running, so it was not archived. Try again when it finishes, or choose Save only.",
    has_children: "This conversation has child conversations, so it was not archived. Choose Save only.",
    failed: "Could not complete the request. Please try again.",
  },
};

export function RecapPill({ agentId, workspaceId, openPopover }: PluginComposerPillItemProps) {
  const [config, setConfig] = useState<RecapSettings>();
  useSubscription(recapSettingsChanged, {}, setConfig);
  const settings = useSettings(preferences);
  const agent = useAgent(agentId, (current) => ({
    parentAgentId: current.parentAgentId,
    labels: current.labels,
    background: current.background,
  }));
  if (!config?.enabled || !agentId || !workspaceId) return null;
  if (agent && (hasParent(agent) || agent.background)) return null;
  const english = settings.status === "ready" && settings.values.english;
  const t = english ? en : ko;
  return <ComposerPill icon="Archive" label={t.label} title={t.heading}
    onPress={() => openPopover((props) => <RecapPopover {...props} agentId={agentId} english={english} />)} />;
}

type PopoverProps = PluginComposerPillPopoverProps & { agentId: string; english: boolean };
type SaveTarget = { generation: string | null; scope: RecapScope; requestId: string };

function RecapPopover({ agentId, english, theme, layout, close }: PopoverProps) {
  const loadDraft = useRpc(recapDraft);
  const submitSave = useRpc(recapSave);
  const runSummarize = useRpc(recapSummarize);
  const t = english ? en : ko;
  const { colors } = theme;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>();
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [origin, setOrigin] = useState<"manual" | "agent">("manual");
  const [target, setTarget] = useState<SaveTarget>();
  const [busy, setBusy] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "warning" | "danger"; text: string }>();
  const [done, setDone] = useState(false);
  const mounted = useRef(true);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const jobId = useRef<string | undefined>(undefined);

  const cancelJob = useCallback((id: string) => {
    void runSummarize({ agentId, action: "cancel", jobId: id }).catch(() => {});
  }, [agentId, runSummarize]);
  const cancelRef = useRef(cancelJob);
  cancelRef.current = cancelJob;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pollTimer.current) clearTimeout(pollTimer.current);
      if (jobId.current) cancelRef.current(jobId.current);
    };
  }, []);

  const fetchDraft = useCallback(async () => {
    setLoading(true);
    setLoadError(undefined);
    try {
      const result = await loadDraft({ agentId });
      if (!mounted.current) return;
      if (result.status !== "ready") {
        setLoadError(t.errors[result.status]);
        return;
      }
      setTitle(result.title);
      setSummary(result.summary);
      setFiles(result.files);
      setOrigin("manual");
      setTarget({ generation: result.generation, scope: result.scope, requestId: result.requestId });
    } catch {
      if (mounted.current) setLoadError(t.errors.failed);
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [agentId, loadDraft, t.errors]);

  useEffect(() => { void fetchDraft(); }, [fetchDraft]);

  async function followSummary(request: Promise<RecapSummarizeState>) {
    try {
      const state = await request;
      if (!mounted.current) {
        // The popover closed before the start response arrived.
        if (state.state === "running") cancelJob(state.jobId);
        return;
      }
      if (state.state === "running") {
        const id = state.jobId;
        jobId.current = id;
        pollTimer.current = setTimeout(() => { void followSummary(runSummarize({ agentId, action: "status", jobId: id })); }, 900);
        return;
      }
      jobId.current = undefined;
      setSummarizing(false);
      if (state.state === "done") {
        setTitle(state.title);
        setSummary(state.summary);
        if (state.files.length) setFiles(state.files);
        setOrigin("agent");
        const done = t.aiDone(state.provider, state.model);
        setNotice(state.cleanupError
          ? { tone: "warning", text: `${done} ${t.aiCleanupFailed(state.cleanupError)}` }
          : { tone: "success", text: done });
      } else {
        setNotice({ tone: "danger", text: state.state === "error" ? state.error : t.aiLost });
      }
    } catch {
      if (mounted.current) {
        setSummarizing(false);
        setNotice({ tone: "danger", text: t.errors.failed });
      }
    }
  }

  function handleGenerateAi() {
    if (busy || summarizing) return;
    if (pollTimer.current) clearTimeout(pollTimer.current);
    setSummarizing(true);
    setNotice(undefined);
    void followSummary(runSummarize({ agentId, action: "start", language: english ? "en" : "ko" }));
  }

  // Refresh only where the recap is saved. The user's edited title and summary stay as they are.
  async function refreshTarget() {
    const result = await loadDraft({ agentId });
    if (!mounted.current) return;
    if (result.status === "ready") setTarget({ generation: result.generation, scope: result.scope, requestId: result.requestId });
    setNotice({ tone: "warning", text: result.status === "ready" ? t.errors.conflict : t.errors[result.status] });
  }

  async function handleSave(archive: boolean) {
    if (busy || summarizing || !target?.generation || !title.trim() || !summary.trim()) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await submitSave({
        agentId, generation: target.generation, scope: target.scope, requestId: target.requestId,
        title: title.trim(), summary: summary.trim(), files, origin, archive,
      });
      if (!mounted.current) return;
      if (result.status === "saved") {
        setNotice({ tone: "success", text: t.saved });
        setDone(true);
      } else if (result.status === "saved_and_archived") {
        setNotice({ tone: "success", text: t.savedAndArchived });
        setDone(true);
      } else if (result.status === "saved_archive_failed") {
        setNotice({ tone: "warning", text: t.savedArchiveFailed });
        setDone(true);
      } else if (result.status === "conflict") {
        await refreshTarget();
      } else {
        setNotice({ tone: "warning", text: t.errors[result.status] });
      }
    } catch {
      if (mounted.current) setNotice({ tone: "danger", text: t.errors.failed });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const titleLen = title.trim().length;
  const summaryLen = summary.trim().length;
  const locked = busy || summarizing || done;
  const projectOnly = target?.scope.kind === "workspace";
  const canSave = !locked && Boolean(target?.generation) && titleLen > 0 && titleLen <= 120 && summaryLen > 0 && summaryLen <= 1200;

  return <View style={{ padding: 14, gap: 10, width: layout.compact ? "100%" : 420, maxWidth: "100%", flexShrink: 1 }}>
    <View style={{ gap: 4 }}>
      <Row>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: font(theme, "lg"), fontWeight: "600" }}>{t.heading}</Text>
        {!loading && !loadError && <Badge theme={theme} label={projectOnly ? t.scopeWorkspace : t.scopeProject} />}
      </Row>
      <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm"), lineHeight: font(theme, "sm") + 5 }}>{t.subtitle}</Text>
    </View>
    {loading ? <Text style={{ color: colors.foregroundMuted, fontSize: font(theme), paddingVertical: 12 }}>{t.loading}</Text>
      : loadError ? <View style={{ gap: 8 }}>
        <Banner theme={theme} tone="warning" text={loadError} />
        <Row><ActionButton theme={theme} label={t.retry} onPress={() => void fetchDraft()} /></Row>
      </View> : <ScrollView style={{ maxHeight: 280 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 10 }}>
        {!target?.generation && <Banner theme={theme} tone="warning" text={t.noDb} />}
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm"), fontWeight: "600" }}>{t.titleLabel}</Text>
          <Field theme={theme} value={title} onChangeText={setTitle} editable={!locked}
            accessibilityLabel={t.titleLabel} placeholder={t.titlePlaceholder} />
          <Text style={{ color: titleLen > 120 ? colors.statusDanger : colors.foregroundMuted, fontSize: 12 }}>{titleLen}/120</Text>
        </View>
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm"), fontWeight: "600" }}>{t.summaryLabel}</Text>
          <Field theme={theme} multiline value={summary} onChangeText={setSummary} editable={!locked}
            accessibilityLabel={t.summaryLabel} placeholder={t.summaryPlaceholder} style={{ minHeight: 104 }} />
          <Text style={{ color: summaryLen > 1200 ? colors.statusDanger : colors.foregroundMuted, fontSize: 12 }}>{summaryLen}/1200</Text>
        </View>
        {files.length > 0 && <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm"), fontWeight: "600" }}>{t.filesLabel}</Text>
          <Row>{files.map((file) => <Badge key={file} theme={theme} singleLine label={file} />)}</Row>
        </View>}
        {projectOnly && <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t.aiProjectOnly}</Text>}
        {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
      </ScrollView>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
      {!loading && !loadError && !done && <>
        <ActionButton theme={theme} variant="secondary" size="sm"
          label={summarizing ? t.generatingAi : t.generateAi} disabled={busy || summarizing || projectOnly} onPress={handleGenerateAi} />
        <ActionButton theme={theme} variant="secondary" size="sm" label={busy ? t.saving : t.saveOnly} disabled={!canSave} onPress={() => void handleSave(false)} />
        <ActionButton theme={theme} variant="primary" size="sm" label={busy ? t.saving : t.saveAndArchive} disabled={!canSave} onPress={() => void handleSave(true)} />
      </>}
      <ActionButton theme={theme} variant="subtle" size="sm" label={done ? t.close : t.cancel} disabled={busy} onPress={close} />
    </View>
  </View>;
}
