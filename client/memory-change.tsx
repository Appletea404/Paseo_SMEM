import { useRpc, useSettings, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { z } from "zod";
import { managementSettings, memoryChange, memoryChangeResolve, type ManagementSettings, type MemoryChangeView, type StyleOverlap } from "../shared/contracts.ts";
import { preferences } from "../shared/agents.ts";
import { ActionButton, Badge, Banner, Field, font, radius, Row, Section, SettingRow, SwitchRow } from "./controls.tsx";
import type { Language } from "./memory.tsx";
import { StyleComparison } from "./style-comparison.tsx";

type Theme = PluginHostProps["theme"];
type Loaded = z.output<typeof memoryChange.output>;
type Target = MemoryChangeView["targets"][number];
export type Notice = { tone: "success" | "warning" | "danger"; text: string };

const ko = {
  loading: "기억 변경 제안을 불러오는 중입니다.", unavailable: "사용할 수 없는 제안", retry: "다시 불러오기",
  loadError: "최신 상태를 불러오지 못했습니다.", error: "변경 사항을 확인하지 못했습니다.",
  titles: {
    forget: "이 기억을 삭제할까요?", revise: "이 기억을 수정할까요?", merge: "비슷한 기억을 하나로 합칠까요?",
    contradiction: "서로 어긋나는 기억을 정리할까요?", decay: "오래 쓰지 않은 기억을 삭제할까요?",
  } satisfies Record<MemoryChangeView["kind"], string>,
  status: { applied: "변경 완료", dismissed: "그대로 유지", expired: "만료됨" },
  decayHint: "마지막 사용 후 90일이 지났고, 그 뒤 30일 이상 다른 기억을 조회하는 동안 한 번도 쓰이지 않았습니다.",
  chooseMany: "삭제할 기억을 모두 선택해 주세요.", chooseOne: "수정할 기억을 하나 선택해 주세요.",
  keep: "남길 기억", removed: "삭제할 기억", target: "대상 기억", text: "저장할 문구", reason: "제안 이유",
  collections: { approved: "승인 기억", auto: "자동 기억" }, pinned: "고정됨",
  categories: { preference: "선호", procedure: "절차", style: "스타일" } as Record<string, string>,
  scopes: { host: "이 호스트의 모든 프로젝트", project: "프로젝트", workspace: "워크스페이스" } as Record<string, string>,
  missing: "제안 후 바뀌었거나 삭제된 기억입니다.",
  stale: "대상 기억이 바뀌어 이 제안을 적용할 수 없습니다. 그대로 유지를 선택해 주세요.",
  revealed: (texts: string) => `삭제하면 이전 스타일이 다시 적용됩니다: ${texts}`,
  revealedDone: (texts: string) => `이전 스타일이 다시 적용됩니다: ${texts}`,
  unpins: "삭제하면 새 대화 고정도 함께 해제됩니다.",
  leavesStartup: "문구를 바꾸면 새 대화 시작 때 전달하는 대상(고정 포함)에서 빠집니다.",
  unpinnedDone: "고정도 해제되었습니다.",
  running: "이미 진행 중인 대화에 전달된 내용은 회수되지 않습니다.",
  forget: "삭제", revise: "수정", apply: "적용", dismiss: "그대로 유지", edit: "문구 수정",
  invalid: "선택한 기억과 문구를 확인해 주세요. 자동 기억은 320자 이하 한 줄이어야 하며 경로·주소·이메일·비밀 정보·일회성 표현을 포함할 수 없습니다.",
  conflict: "기억이나 DB가 바뀌었습니다. 아무것도 변경하지 않았습니다. 최신 내용을 다시 확인해 주세요.",
  duplicate: "같은 범위에 같은 내용의 기억이 이미 있습니다. 아무것도 변경하지 않았습니다.",
  settings: {
    title: "대화 중 기억 수정·삭제 카드",
    hint: "‘저장된 말투 기억을 삭제해 줘’처럼 직접 요청하면 에이전트가 확인 카드를 띄웁니다. 카드에서 확인하기 전에는 아무것도 바뀌지 않습니다. 새로 열거나 다시 불러온 대화부터 적용됩니다.",
    loading: "기억 관리 설정을 불러오는 중입니다.", failed: "기억 관리 설정을 처리하지 못했습니다.",
  },
};
const en: typeof ko = {
  loading: "Loading memory change…", unavailable: "Suggestion unavailable", retry: "Retry",
  loadError: "Could not load the latest status.", error: "Could not confirm the change.",
  titles: {
    forget: "Delete this memory?", revise: "Update this memory?", merge: "Combine these similar memories?",
    contradiction: "Resolve these conflicting memories?", decay: "Delete this unused memory?",
  },
  status: { applied: "Changed", dismissed: "Kept as is", expired: "Expired" },
  decayHint: "Last used over 90 days ago, and not used on at least 30 later days when other memories were looked up.",
  chooseMany: "Select every memory you want to delete.", chooseOne: "Select the memory you want to update.",
  keep: "Memory to keep", removed: "Memories to delete", target: "Memory", text: "Wording to save", reason: "Why",
  collections: { approved: "Approved", auto: "Automatic" }, pinned: "Pinned",
  categories: { preference: "Preference", procedure: "Procedure", style: "Style" },
  scopes: { host: "All projects on this host", project: "Project", workspace: "Workspace" },
  missing: "This memory was changed or deleted after the suggestion.",
  stale: "The memories changed, so this suggestion can no longer be applied. Choose Keep as is.",
  revealed: (texts) => `Deleting brings an earlier style back into use: ${texts}`,
  revealedDone: (texts) => `An earlier style is back in use: ${texts}`,
  unpins: "Deleting also unpins it from new conversations.",
  leavesStartup: "Changing the wording removes it, and any pin, from what new conversations receive at startup.",
  unpinnedDone: "It was also unpinned.",
  running: "Text already sent to running conversations cannot be withdrawn.",
  forget: "Delete", revise: "Update", apply: "Apply", dismiss: "Keep as is", edit: "Edit text",
  invalid: "Check the selection and wording. Automatic memories must be one line of up to 320 characters without paths, addresses, emails, secrets or one-off wording.",
  conflict: "The memory or database changed, so nothing was updated. Review the latest details.",
  duplicate: "The same memory already exists in this scope, so nothing was updated.",
  settings: {
    title: "Memory edit and delete cards in chat",
    hint: "When you directly ask to delete or change a saved memory, the agent posts a confirmation card. Nothing changes until you confirm it. Applies to conversations opened or reloaded from now on.",
    loading: "Loading memory management settings.", failed: "Memory management settings could not be processed.",
  },
};

export function useManagementSettings() {
  const configure = useRpc(managementSettings);
  const [values, setValues] = useState<ManagementSettings>();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    void configure({}).then((loaded) => { if (active) setValues(loaded); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [configure]);
  async function toggle(key: keyof ManagementSettings) {
    if (!values || saving) return;
    setSaving(true);
    setFailed(false);
    try { setValues(await configure({ [key]: !values[key] })); }
    catch { setFailed(true); }
    finally { setSaving(false); }
  }
  return { values, failed, saving, toggle };
}

export function ChatEditsSwitch({ theme, compact, language }: { theme: Theme; compact: boolean; language: Language }) {
  const { values, failed, saving, toggle } = useManagementSettings();
  const t = (language === "en" ? en : ko).settings;
  return <>
    {values ? <SwitchRow theme={theme} compact={compact} title={t.title} description={t.hint} value={values.chatEdits} disabled={saving} onToggle={() => void toggle("chatEdits")} />
      : !failed && <SettingRow theme={theme} compact={compact} description={t.loading} />}
    {failed && <SettingRow theme={theme} compact={compact}><Banner theme={theme} tone="danger" text={t.failed} /></SettingRow>}
  </>;
}

type CardProps = { theme: Theme; compact: boolean; requestId: string; names?: Record<string, string>; onChanged?: (result: Notice) => void };

export function MemoryChangeCard(props: CardProps) {
  return <Change key={props.requestId} {...props} />;
}

function Change({ theme, compact, requestId, names, onChanged }: CardProps) {
  const fetchChange = useRpc(memoryChange);
  const resolve = useRpc(memoryChangeResolve);
  const settings = useSettings(preferences);
  const english = settings.status === "ready" && settings.values.english;
  const t = english ? en : ko;
  const { colors } = theme;
  const [loaded, setLoaded] = useState<Loaded>();
  const [loadError, setLoadError] = useState<string>();
  // Positions to delete, or the single position to update for a revise request.
  const [selected, setSelected] = useState<number[]>([]);
  const [draft, setDraft] = useState("");
  const [preview, setPreview] = useState<{ overlap: StyleOverlap; changed: boolean }>();
  const [busy, setBusy] = useState(false);
  // The effects of a new selection are still loading, so it cannot be confirmed yet.
  const [previewing, setPreviewing] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const initialized = useRef(false);
  const mounted = useRef(true);
  const latest = useRef(0);

  const refresh = useCallback(async (remove?: number[]) => {
    const current = ++latest.current;
    try {
      const next = await fetchChange({ requestId, remove });
      if (current !== latest.current) return;
      setLoaded(next);
      setLoadError(undefined);
      if (next.request && !initialized.current) {
        initialized.current = true;
        const { kind, targets, proposedText } = next.request;
        setDraft(proposedText);
        // Only a single match is selected in advance. The user picks among several.
        setSelected(kind === "merge" || kind === "contradiction" ? targets.slice(1).map(({ position }) => position)
          : targets.length === 1 ? targets.map(({ position }) => position) : []);
      }
    } catch (e) { if (current === latest.current) setLoadError(String(e)); }
    if (current === latest.current) setPreviewing(false);
  }, [fetchChange, requestId]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; latest.current++; };
  }, [refresh]);

  const request = loaded?.request;
  const generation = loaded?.generation;
  const combines = request?.kind === "merge" || request?.kind === "contradiction";
  const updates = combines || request?.kind === "revise";
  const kept = combines ? request?.targets[0] : request?.kind === "revise" ? request.targets.find(({ position }) => position === selected[0]) : undefined;
  const removed = request && request.kind !== "revise" ? request.targets.filter(({ position }) => selected.includes(position)) : [];

  function pick(position: number) {
    if (!request) return;
    const next = request.kind === "revise" ? [position]
      : selected.includes(position) ? selected.filter((item) => item !== position) : [...selected, position];
    setSelected(next);
    setPreview(undefined);
    setNotice(undefined);
    if (request.kind !== "forget") return;
    setPreviewing(true);
    void refresh(next);
  }

  async function submit(action: "apply" | "dismiss") {
    if (!request || !generation || busy || (action === "apply" && previewing)) return;
    // A preview that is still on its way must not replace the result.
    latest.current++;
    setPreviewing(false);
    setBusy(true);
    setNotice(undefined);
    try {
      const base = { generation, requestId, revision: request.revision };
      const expected = ({ position, text, sourceHash }: Target) => ({ position, expectedText: text, expectedSourceHash: sourceHash });
      const result = await resolve(action === "dismiss" ? { action, ...base } : {
        action, ...base, remove: removed.map(expected),
        update: kept && { ...expected(kept), text: draft, overlapToken: preview?.overlap.token },
      });
      // The list this card was in is gone, so it must not be told to reload either.
      if (!mounted.current) return;
      const { status } = result;
      if (status === "applied" || status === "dismissed" || status === "expired") {
        const notes = status === "applied" ? [result.revealed?.length ? t.revealedDone(result.revealed.join(" · ")) : "", result.unpinned ? t.unpinnedDone : "", t.running] : [];
        const done: Notice = { tone: status === "expired" ? "warning" : "success", text: notes.filter(Boolean).join(" ") };
        onChanged?.({ ...done, text: [`${t.status[status]}.`, done.text].filter(Boolean).join(" ") });
        setPreview(undefined);
        setLoaded({ generation, request: { ...request, status, targets: [], revealed: [], proposedText: "", reason: "" } });
        if (done.text) setNotice(done);
        return;
      }
      if (status === "overlap") {
        if (result.overlap) setPreview({ overlap: result.overlap, changed: Boolean(preview) });
        return;
      }
      setPreview(undefined);
      setNotice({ tone: "warning", text: status === "not_found" ? t.unavailable : t[status] });
      if (status === "conflict" || status === "not_found") {
        initialized.current = false;
        await refresh();
      }
    } catch (e) {
      if (!mounted.current) return;
      setNotice({ tone: "danger", text: `${t.error} ${String(e)}` });
      // The preview was dropped above, so load it again for the selection that is still open.
      if (request.kind === "forget") { setPreviewing(true); void refresh(selected); }
    } finally { if (mounted.current) setBusy(false); }
  }

  if (!loaded && !loadError) return <Text style={{ color: colors.foregroundMuted, fontSize: 13, paddingVertical: 4 }}>{t.loading}</Text>;
  const loadBanner = loadError ? <>
    <Banner theme={theme} tone="warning" text={`${t.loadError} ${loadError}`} />
    <Row><ActionButton theme={theme} label={t.retry} disabled={busy} onPress={() => void refresh(request?.kind === "forget" ? selected : undefined)} /></Row>
  </> : undefined;
  if (!request || request.status !== "pending") return <Section theme={theme}>
    <SettingRow theme={theme} compact={compact}>
      <Row><Badge theme={theme} tone={request?.status === "applied" ? "accent" : "neutral"}
        label={request && request.status !== "pending" ? t.status[request.status] : t.unavailable} /></Row>
      {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
      {loadBanner}
    </SettingRow>
  </Section>;

  if (preview && kept) return <Section theme={theme}>
    <SettingRow theme={theme} compact={compact}>
      <StyleComparison theme={theme} compact={compact} language={english ? "en" : "ko"} overlap={preview.overlap} changed={preview.changed}
        text={draft.trim()} scope={kept.scope.kind} busy={busy || !generation}
        onKeep={() => void submit("dismiss")} onUse={() => void submit("apply")} editLabel={t.edit} onEdit={() => setPreview(undefined)} />
      {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
      {loadBanner}
    </SettingRow>
  </Section>;

  const { kind, targets, reason, revealed } = request;
  const several = !combines && targets.length > 1;
  const usable = combines ? targets.every(({ available }) => available) : targets.some(({ available }) => available);
  const chosen = [...removed, ...(kept ? [kept] : [])];
  const limit = kept?.collection === "approved" ? 800 : 320;
  const { length } = draft.trim();
  const rewords = Boolean(kept && draft.trim() !== kept.text.trim());
  const ready = usable && !previewing && !loadError && chosen.length > 0 && chosen.every(({ available }) => available) &&
    (!updates || (Boolean(kept) && (rewords ? length > 0 && length <= limit : combines)));

  function scopeLabel({ kind, id }: Target["scope"]) {
    const label = t.scopes[kind] ?? kind;
    return kind === "host" ? label : `${label} · ${names?.[id] ? `${names[id]} (${id})` : id}`;
  }

  function memory(target: Target) {
    const body = <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
      <Row>
        <Badge theme={theme} label={t.collections[target.collection]} />
        <Badge theme={theme} singleLine label={scopeLabel(target.scope)} />
        {target.category && <Badge theme={theme} label={t.categories[target.category] ?? target.category} />}
        {target.pinned && <Badge theme={theme} tone="accent" label={t.pinned} />}
      </Row>
      <Text style={{ color: target.available ? colors.foreground : colors.foregroundMuted, fontSize: font(theme), lineHeight: 20 }}>{target.available ? target.text : t.missing}</Text>
    </View>;
    if (!several) return <View key={target.position} style={{ flexDirection: "row" }}>{body}</View>;
    const checked = selected.includes(target.position);
    const disabled = busy || !target.available;
    return <Pressable key={target.position} accessibilityRole={kind === "revise" ? "radio" : "checkbox"} accessibilityState={{ checked, disabled }}
      aria-checked={checked} accessibilityLabel={target.text || t.missing} disabled={disabled} onPress={() => pick(target.position)}
      style={({ pressed }) => ({
        padding: 10, gap: 10, borderRadius: radius.control, borderWidth: 1, flexDirection: "row", alignItems: "center", opacity: target.available ? 1 : 0.45,
        borderColor: checked ? colors.accent : colors.border, backgroundColor: checked || pressed ? colors.surface2 : colors.surface0,
      })}>
      <Icon name={checked ? "CircleCheck" : "Circle"} size={17} color={checked ? colors.accent : colors.foregroundMuted} />
      {body}
    </Pressable>;
  }

  return <Section theme={theme} title={t.titles[kind]}>
    {combines ? <SettingRow key="keep" theme={theme} compact={compact} title={t.keep}>{targets.slice(0, 1).map(memory)}</SettingRow> : undefined}
    <SettingRow key="targets" theme={theme} compact={compact} title={combines ? t.removed : t.target}
      description={several ? (kind === "revise" ? t.chooseOne : t.chooseMany) : kind === "decay" ? t.decayHint : undefined}>
      {(combines ? targets.slice(1) : targets).map(memory)}
    </SettingRow>
    {updates ? <SettingRow key="text" theme={theme} compact={compact} title={t.text}>
      <Field theme={theme} value={draft} onChangeText={setDraft} editable={!busy} multiline={kept?.collection === "approved"} accessibilityLabel={t.text} />
      <Text style={{ color: length > limit ? colors.statusDanger : colors.foregroundMuted, fontSize: 13 }}>{`${length}/${limit}`}</Text>
    </SettingRow> : undefined}
    {reason ? <SettingRow key="reason" theme={theme} compact={compact} title={t.reason} description={reason} /> : undefined}
    <SettingRow key="actions" theme={theme} compact={compact}>
      {!usable && <Banner theme={theme} tone="warning" text={t.stale} />}
      {removed.length > 0 && revealed.length > 0 && <Banner theme={theme} tone="warning" text={t.revealed(revealed.join(" · "))} />}
      {removed.some(({ pinned }) => pinned) && <Banner theme={theme} tone="warning" text={t.unpins} />}
      {rewords && kept?.leavesStartup && <Banner theme={theme} tone="warning" text={t.leavesStartup} />}
      <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t.running}</Text>
      <Row>
        <ActionButton theme={theme} variant={updates ? "primary" : "danger"} size="sm" disabled={busy || !generation || !ready}
          label={combines ? t.apply : kind === "revise" ? t.revise : t.forget} onPress={() => void submit("apply")} />
        <ActionButton theme={theme} variant="secondary" size="sm" label={t.dismiss} disabled={busy || !generation} onPress={() => void submit("dismiss")} />
      </Row>
      {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
      {loadBanner}
    </SettingRow>
  </Section>;
}
