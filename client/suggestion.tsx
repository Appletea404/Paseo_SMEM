import { useRpc, useSettings, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text } from "react-native";
import type { z } from "zod";
import { memorySuggestion, memorySuggestionItem, memorySuggestionResolve, type StyleOverlap } from "../shared/contracts.ts";
import { preferences } from "../shared/agents.ts";
import { ActionButton, Badge, Banner, Field, Row, Section, Segmented, SettingRow } from "./controls.tsx";
import { StyleComparison } from "./style-comparison.tsx";

type Loaded = z.output<typeof memorySuggestion.output>;
type SavedScope = "local" | "host";

type Notice = { tone: "success" | "warning" | "danger"; text: string };

const ko = {
  loading: "기억 제안을 불러오는 중입니다.", unavailable: "사용할 수 없는 제안", retry: "다시 불러오기",
  loadError: "최신 상태를 불러오지 못했습니다.", error: "변경 사항을 확인하지 못했습니다.",
  project: "이 프로젝트만", workspace: "이 워크스페이스만", host: "이 호스트의 모든 프로젝트",
  saved: "저장됨", duplicate: "이미 저장된 기억", dismissed: "건너뜀", muted: "다시 묻지 않음", expired: "만료됨",
  kept: "기존 스타일을 유지했습니다.", edit: "문구·범위 수정",
  invalid: "240자 이하 한 줄로, 경로·주소·이메일·비밀 정보·일회성 표현 없이 입력해 주세요.",
  conflict: "기억이나 DB가 바뀌었습니다. 최신 내용을 다시 확인해 주세요.",
  directive: "문구나 범위를 바꿀 수 있습니다. 기존 스타일과 겹치면 저장 전에 다시 확인합니다.",
  "directive-agent": "AI가 지시 내용을 정리해 제안했습니다. 문구나 범위를 수정한 뒤 저장할 수 있습니다.",
  repeat: (count: number) => `이 작업 공간에서 ${count}번 반복된 요청입니다. 문구를 수정한 뒤 저장할 수 있습니다.`,
  agent: "AI가 반복된 요청을 정리해 제안했습니다. 문구를 수정한 뒤 저장할 수 있습니다.",
  question: "아래 내용을 기억할까요?", placeholder: "기억할 문구 (240자 이하)", scope: "저장 범위",
  save: "저장", skip: "건너뛰기", mute: "다시 묻지 않기",
};
const en: typeof ko = {
  loading: "Loading memory suggestion…", unavailable: "Suggestion unavailable", retry: "Retry",
  loadError: "Could not load the latest status.", error: "Could not confirm the change.",
  project: "This project only", workspace: "This workspace only", host: "All projects on this host",
  saved: "Saved", duplicate: "Already saved", dismissed: "Skipped", muted: "Muted", expired: "Expired",
  kept: "Kept current style", edit: "Edit text or scope",
  invalid: "Use one line of up to 240 characters. Omit paths, addresses, emails, secrets and one-off wording.",
  conflict: "The memory or database changed. Review the latest details.",
  directive: "Edit the text or scope. If it overlaps a saved style, you can compare them before saving.",
  "directive-agent": "The agent refined your instruction into a memory. You can edit the text or scope before saving.",
  repeat: (count) => `Requested ${count} times in this workspace. You can edit the wording before saving.`,
  agent: "The agent summarized a repeated request. You can edit it before saving.",
  question: "Remember this request?", placeholder: "Memory text (up to 240 characters)", scope: "Scope",
  save: "Save", skip: "Skip", mute: "Don't ask again",
};

type CardProps = PluginTimelineItemProps<z.output<typeof memorySuggestionItem.schema>>;

export function MemorySuggestionCard(props: CardProps) {
  return <Suggestion key={props.item.data.suggestionId} {...props} />;
}

function Suggestion({ theme, layout, item }: CardProps) {
  const fetchSuggestion = useRpc(memorySuggestion);
  const resolve = useRpc(memorySuggestionResolve);
  const settings = useSettings(preferences);
  const english = settings.status === "ready" && settings.values.english;
  const t = english ? en : ko;
  const [loaded, setLoaded] = useState<Loaded>();
  const [loadError, setLoadError] = useState<string>();
  const [draft, setDraft] = useState("");
  const [scope, setScope] = useState<SavedScope>("host");
  const [preview, setPreview] = useState<{ overlap: StyleOverlap; changed?: boolean }>();
  const [kept, setKept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [duplicate, setDuplicate] = useState(false);
  const initialized = useRef(false);
  const request = useRef(0);
  const { suggestionId } = item.data;
  const compact = layout.compact;
  const muted = theme.colors.foregroundMuted;

  const refresh = useCallback(async () => {
    const current = ++request.current;
    try {
      const next = await fetchSuggestion({ suggestionId });
      if (current !== request.current) return;
      setLoaded(next);
      setLoadError(undefined);
      if (next.suggestion && !initialized.current) {
        initialized.current = true;
        setDraft(next.suggestion.text);
        setScope(next.suggestion.requestedScope ?? "host");
        setPreview(next.suggestion.overlap ? { overlap: next.suggestion.overlap } : undefined);
      }
    } catch (e) { if (current === request.current) setLoadError(String(e)); }
  }, [fetchSuggestion, suggestionId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const suggestion = loaded?.suggestion;
  const generation = loaded?.generation;
  async function submit(action: "save" | "dismiss" | "mute") {
    if (!suggestion || !generation || busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const base = { generation, suggestionId: suggestion.id, revision: suggestion.revision };
      const result = action === "save"
        ? await resolve({ action, ...base, text: draft, scope, overlapToken: preview?.overlap.token })
        : await resolve({ action, ...base });
      const { status } = result;
      if (status === "overlap" && result.overlap) {
        setPreview({ overlap: result.overlap, changed: Boolean(preview) });
        return;
      }
      if (status === "conflict") initialized.current = false;
      setDuplicate(status === "duplicate");
      setKept(status === "dismissed" && Boolean(preview));
      if (status === "conflict" || status === "invalid") setNotice({ tone: "warning", text: t[status] });
      if (status === "saved" || status === "duplicate" || status === "dismissed" || status === "muted" || status === "expired") {
        setLoaded({ generation, suggestion: {
          ...suggestion, status: status === "duplicate" ? "saved" : status, text: action === "save" ? draft.trim() : "",
          savedScope: action === "save" ? scope : suggestion.savedScope, revision: suggestion.revision + 1,
        } });
      }
      if (status !== "invalid") await refresh();
    } catch (e) { setNotice({ tone: "danger", text: `${t.error} ${String(e)}` }); }
    finally { setBusy(false); }
  }

  if (!loaded && !loadError) return <Text style={{ color: muted, fontSize: 13, paddingVertical: 4 }}>{t.loading}</Text>;
  const loadBanner = loadError ? <>
    <Banner theme={theme} tone="warning" text={`${t.loadError} ${loadError}`} />
    <Row><ActionButton theme={theme} label={t.retry} disabled={busy} onPress={() => void refresh()} /></Row>
  </> : undefined;
  if (!suggestion) return <Section theme={theme}>
    <SettingRow theme={theme} compact={compact}><Row><Badge theme={theme} label={t.unavailable} /></Row>{loadBanner}</SettingRow>
  </Section>;

  const localLabel = t[suggestion.localKind];
  if (suggestion.status !== "pending") {
    let label = t[suggestion.status];
    if (suggestion.status === "saved") label = duplicate ? t.duplicate : `${t.saved} (${suggestion.savedScope === "host" ? t.host : localLabel})`;
    if (suggestion.status === "dismissed" && (kept || suggestion.styleReview)) label = t.kept;
    return <Section theme={theme}>
      <SettingRow theme={theme} compact={compact}>
        <Row><Badge theme={theme} tone={suggestion.status === "saved" ? "accent" : "neutral"} label={label} /></Row>
        {suggestion.text ? <Text style={{ color: muted, fontSize: 13 }}>{suggestion.text}</Text> : undefined}
        {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
        {loadBanner}
      </SettingRow>
    </Section>;
  }

  if (preview) return <Section theme={theme}>
    <SettingRow theme={theme} compact={compact}>
      <StyleComparison theme={theme} compact={compact} language={english ? "en" : "ko"}
        overlap={preview.overlap} changed={preview.changed} text={draft.trim()}
        scope={scope === "host" ? "host" : suggestion.localKind} busy={busy || !generation}
        onKeep={() => void submit("dismiss")} onUse={() => void submit("save")}
        editLabel={t.edit} onEdit={() => { setPreview(undefined); setNotice(undefined); }} />
      {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
      {loadBanner}
    </SettingRow>
  </Section>;

  const length = draft.trim().length;
  const description = suggestion.origin === "repeat" ? t.repeat(suggestion.occurrences) : t[suggestion.origin];
  return <Section theme={theme} title={t.question}>
    <SettingRow key="text" theme={theme} compact={compact} description={description}>
      <Field theme={theme} value={draft} onChangeText={setDraft} editable={!busy} accessibilityLabel={t.placeholder} placeholder={t.placeholder} />
      <Text style={{ color: length > 240 ? theme.colors.statusDanger : muted, fontSize: 13 }}>{`${length}/240`}</Text>
    </SettingRow>
    <SettingRow key="scope" theme={theme} compact={compact} title={t.scope}>
      <Segmented<SavedScope> theme={theme} value={scope} disabled={busy} onChange={setScope}
        options={[{ value: "host", label: t.host }, { value: "local", label: localLabel }]} />
    </SettingRow>
    <SettingRow key="actions" theme={theme} compact={compact}>
      <Row>
        <ActionButton theme={theme} variant="primary" size="sm" label={t.save} disabled={busy || !generation || !length || length > 240} onPress={() => void submit("save")} />
        <ActionButton theme={theme} variant="secondary" size="sm" label={t.skip} disabled={busy || !generation} onPress={() => void submit("dismiss")} />
        {suggestion.origin !== "directive" && suggestion.origin !== "directive-agent" && <ActionButton theme={theme} variant="subtle" size="sm" label={t.mute} disabled={busy || !generation} onPress={() => void submit("mute")} />}
      </Row>
      {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
      {loadBanner}
    </SettingRow>
  </Section>;
}
