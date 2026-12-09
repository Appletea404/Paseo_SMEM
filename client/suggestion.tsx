import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text } from "react-native";
import type { z } from "zod";
import { memorySuggestion, memorySuggestionItem, memorySuggestionResolve } from "../shared/contracts.ts";
import { ActionButton, Badge, Banner, Field, Row, Section, Segmented, SettingRow } from "./controls.tsx";

type Loaded = z.output<typeof memorySuggestion.output>;
type Resolution = z.output<typeof memorySuggestionResolve.output>["status"];
type SavedScope = "local" | "host";

type Notice = { tone: "success" | "warning" | "danger"; text: string };

const notices: Partial<Record<Resolution, Notice>> = {
  saved: { tone: "success", text: "기억을 저장했습니다." },
  duplicate: { tone: "success", text: "같은 기억이 이미 있어 기존 기억을 그대로 두었습니다." },
  dismissed: { tone: "success", text: "이번 제안을 건너뛰었습니다." },
  muted: { tone: "success", text: "이 요청은 다시 묻지 않습니다." },
  invalid: { tone: "warning", text: "저장할 수 없는 문구입니다. 240자 이하 한 줄로, 경로·주소·이메일·비밀 정보·일회성 표현 없이 입력해 주세요." },
  conflict: { tone: "warning", text: "제안이 이미 처리되었거나 DB가 바뀌었습니다. 최신 상태를 다시 불러왔습니다." },
  expired: { tone: "warning", text: "제안이 만료되었습니다." },
  not_found: { tone: "warning", text: "제안을 찾을 수 없습니다." },
};

export function MemorySuggestionCard({ theme, layout, item }: PluginTimelineItemProps<z.output<typeof memorySuggestionItem.schema>>) {
  const fetchSuggestion = useRpc(memorySuggestion);
  const resolve = useRpc(memorySuggestionResolve);
  const [loaded, setLoaded] = useState<Loaded>();
  const [loadError, setLoadError] = useState<string>();
  const [draft, setDraft] = useState("");
  const [scope, setScope] = useState<SavedScope>("local");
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
      const { status } = action === "save" ? await resolve({ action, ...base, text: draft, scope }) : await resolve({ action, ...base });
      setDuplicate(status === "duplicate");
      setNotice(notices[status]);
      if (status === "saved" || status === "duplicate" || status === "dismissed" || status === "muted" || status === "expired") {
        setLoaded({ generation, suggestion: {
          ...suggestion, status: status === "duplicate" ? "saved" : status, text: action === "save" ? draft.trim() : "",
          savedScope: action === "save" ? scope : suggestion.savedScope, revision: suggestion.revision + 1,
        } });
      }
      if (status !== "invalid") await refresh();
    } catch (e) { setNotice({ tone: "danger", text: `오류: ${String(e)}` }); }
    finally { setBusy(false); }
  }

  if (!loaded && !loadError) return <Text style={{ color: muted, fontSize: 13, paddingVertical: 4 }}>기억 제안을 불러오는 중입니다.</Text>;
  const loadBanner = loadError ? <Banner theme={theme} tone="warning" text={`최신 상태를 불러오지 못했습니다: ${loadError}`} /> : undefined;
  if (!suggestion) return <Section theme={theme}>
    <SettingRow theme={theme} compact={compact}><Row><Badge theme={theme} label="사용할 수 없는 제안" /></Row>{loadBanner}</SettingRow>
  </Section>;

  const localLabel = suggestion.localKind === "project" ? "이 프로젝트" : "이 워크스페이스";
  if (suggestion.status !== "pending") {
    const label = suggestion.status === "saved"
      ? duplicate ? "이미 저장된 기억" : `저장됨 (${suggestion.savedScope === "host" ? "이 호스트 전체" : localLabel})`
      : suggestion.status === "dismissed" ? "건너뜀" : suggestion.status === "muted" ? "다시 묻지 않음" : "만료됨";
    return <Section theme={theme}>
      <SettingRow theme={theme} compact={compact}>
        <Row><Badge theme={theme} tone={suggestion.status === "saved" ? "accent" : "neutral"} label={label} /></Row>
        {suggestion.text ? <Text style={{ color: muted, fontSize: 13 }}>{suggestion.text}</Text> : undefined}
        {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
        {loadBanner}
      </SettingRow>
    </Section>;
  }

  const length = draft.trim().length;
  const description = suggestion.origin === "repeat"
    ? `이 작업 공간에서 ${suggestion.occurrences}번 반복된 요청입니다. 문구를 수정한 뒤 저장할 수 있습니다.`
    : "AI가 반복된 요청을 정리해 제안했습니다. 문구를 수정한 뒤 저장할 수 있습니다.";
  return <Section theme={theme} title="아래 내용을 기억할까요?">
    <SettingRow key="text" theme={theme} compact={compact} description={description}>
      <Field theme={theme} value={draft} onChangeText={setDraft} editable={!busy} placeholder="기억할 문구 (240자 이하)" />
      <Text style={{ color: length > 240 ? theme.colors.statusDanger : muted, fontSize: 13 }}>{`${length}/240자`}</Text>
    </SettingRow>
    <SettingRow key="scope" theme={theme} compact={compact} title="저장 범위">
      <Segmented<SavedScope> theme={theme} value={scope} disabled={busy} onChange={setScope}
        options={[{ value: "local", label: localLabel }, { value: "host", label: "이 호스트 전체" }]} />
    </SettingRow>
    <SettingRow key="actions" theme={theme} compact={compact}>
      <Row>
        <ActionButton theme={theme} variant="primary" size="sm" label="저장" disabled={busy || !generation || !length || length > 240} onPress={() => void submit("save")} />
        <ActionButton theme={theme} variant="secondary" size="sm" label="건너뛰기" disabled={busy || !generation} onPress={() => void submit("dismiss")} />
        <ActionButton theme={theme} variant="subtle" size="sm" label="다시 묻지 않기" disabled={busy || !generation} onPress={() => void submit("mute")} />
      </Row>
      {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
      {loadBanner}
    </SettingRow>
  </Section>;
}
