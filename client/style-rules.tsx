import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { defaultStyleRules, styleSettings, triggerSchema, type StyleRules } from "../shared/contracts.ts";
import { ActionButton, Banner, Field, font, radius, Row, Section, Segmented, SettingRow } from "./controls.tsx";
import type { Language } from "./memory.tsx";

const ko = {
  title: "스타일 저장 규칙", triggers: "한 번에 저장할 말머리",
  help: "이 말머리로 시작한 요청을 기억합니다. 기존 스타일과 겹치면 두 문구를 보여 드리고 선택한 뒤에만 변경합니다. ×를 누르면 말머리가 빠집니다.",
  placeholder: "새 말머리 입력", add: "추가", remove: (word: string) => `${word} 삭제`,
  example: (word: string) => `“${word} 존댓말로 답해 주세요” → “존댓말로 답해 주세요”`,
  empty: "등록한 말머리가 없습니다. 기존 영문 지시와 모든 프로젝트에 대한 지시는 별도로 인식합니다.",
  invalid: "말머리는 글자·숫자·띄어쓰기로 2~32자까지 입력해 주세요.", duplicate: "이미 등록한 말머리입니다.",
  full: "말머리는 12개까지 등록할 수 있습니다.",
  mode: "반복 요청 처리", auto: "자동 저장", confirm: "확인 후 저장", off: "끄기",
  hints: {
    auto: "새 스타일은 자동으로 저장합니다. 기존 스타일과 겹치거나 스타일로 분류되지 않은 반복 요청은 먼저 확인합니다.",
    confirm: "대화에 표시되는 확인 카드에서 문구와 범위를 검토한 뒤 저장합니다.",
    off: "반복 요청을 집계하거나 제안하지 않습니다. 말머리로 시작하는 지시는 계속 인식합니다.",
  },
  count: "저장 기준", unit: (n: number) => `${n}회`,
  window: "같은 프로젝트에서 30일 안에 서로 다른 대화 차례로 요청한 횟수입니다. 프로젝트가 없으면 같은 워크스페이스에서만 셉니다.",
  reset: "기본값 복원", undo: "취소", apply: "규칙 저장", saving: "저장 중…", loading: "규칙을 불러오는 중입니다.",
  saved: "규칙을 저장했습니다. 다음 요청부터 적용됩니다.", dirty: "변경한 규칙은 저장 후 적용됩니다.",
  error: "규칙을 불러오지 못했습니다.", saveError: "저장하지 못했습니다. 입력한 내용을 확인하고 다시 시도해 주세요.",
  conflict: "다른 화면에서 규칙이 바뀌었습니다. 최신 규칙을 불러온 뒤 다시 수정해 주세요.", retry: "다시 불러오기",
};
const en: typeof ko = {
  title: "Style rules", triggers: "Save on first request",
  help: "Start a request with a phrase below to remember what follows. If styles overlap, compare both and choose before the change takes effect. Select × to remove a phrase.",
  placeholder: "New phrase", add: "Add", remove: (word) => `Remove ${word}`,
  example: (word) => `“${word} reply briefly” → “reply briefly”`,
  empty: "No custom phrases. Built-in English and all-project directives still work.",
  invalid: "Use 2–32 letters, numbers and spaces.", duplicate: "This phrase is already on the list.", full: "You can add up to 12 phrases.",
  mode: "Repeated requests", auto: "Automatic", confirm: "Ask first", off: "Off",
  hints: {
    auto: "Save new styles automatically. Ask first when styles overlap or a repeated request is not a recognized style.",
    confirm: "Review the wording and scope on a card in the conversation before saving.",
    off: "Stop counting and suggesting repeated requests. Explicit directives still work.",
  },
  count: "Threshold", unit: (n) => `${n}×`,
  window: "Count distinct turns within 30 days in the same project, or the same workspace when there is no project.",
  reset: "Restore defaults", undo: "Cancel", apply: "Save rules", saving: "Saving…", loading: "Loading rules…",
  saved: "Rules saved. They apply from the next request.", dirty: "Save to apply your changes.",
  error: "Could not load rules.", saveError: "Could not save. Check your changes and try again.",
  conflict: "Rules changed on another screen. Reload the latest rules before editing again.", retry: "Reload",
};

type Props = Pick<PluginHostProps, "theme"> & { compact: boolean; language: Language };

export function StyleRuleEditor({ theme, compact, language }: Props) {
  const rpc = useRpc(styleSettings);
  const [saved, setSaved] = useState<StyleRules>();
  const [draft, setDraft] = useState<StyleRules>(defaultStyleRules);
  const [phrase, setPhrase] = useState("");
  const [notice, setNotice] = useState<"error" | "saveError" | "conflict" | "saved">();
  const [busy, setBusy] = useState(false);
  const t = language === "ko" ? ko : en;
  const { colors } = theme;
  const load = useCallback(async () => {
    setBusy(true);
    try {
      const { rules } = await rpc({});
      setDraft(rules);
      setSaved(rules);
      setPhrase("");
      setNotice(undefined);
    } catch { setNotice("error"); }
    finally { setBusy(false); }
  }, [rpc]);
  useEffect(() => { void load(); }, [load]);
  const input = phrase.normalize("NFKC").trim().replace(/\s+/g, " ");
  const invalid = !input ? undefined : !triggerSchema.safeParse(input).success ? t.invalid
    : draft.triggers.some((word) => word.toLowerCase() === input.toLowerCase()) ? t.duplicate
    : draft.triggers.length >= 12 ? t.full : undefined;
  const dirty = Boolean(input) || JSON.stringify(saved) !== JSON.stringify(draft);
  const blocked = busy || notice === "conflict" || notice === "error";
  const withInput = input && !invalid ? { ...draft, triggers: [...draft.triggers, input] } : draft;
  const example = input && !invalid ? input : draft.triggers[0];
  function change(next: Partial<StyleRules>) {
    setDraft({ ...draft, ...next });
    setNotice(undefined);
  }
  function add() {
    if (blocked || !input || invalid) return;
    change(withInput);
    setPhrase("");
  }
  async function save() {
    if (blocked || !dirty || invalid || !saved) return;
    setBusy(true);
    try {
      const result = await rpc({ expected: saved, rules: withInput });
      if (result.conflict) { setNotice("conflict"); return; }
      setSaved(result.rules);
      setDraft(result.rules);
      setPhrase("");
      setNotice("saved");
    } catch { setNotice("saveError"); }
    finally { setBusy(false); }
  }
  const hint = { fontSize: font(theme, "sm"), color: colors.foregroundMuted, lineHeight: font(theme, "sm") + 6 };
  const message = notice && <Banner theme={theme} tone={notice === "saved" ? "success" : "warning"} text={t[notice]} />;
  const retry = <ActionButton theme={theme} label={t.retry} disabled={busy} onPress={() => void load()} />;
  if (!saved) return <Section theme={theme} title={t.title}>
    <SettingRow theme={theme} compact={compact} description={notice ? undefined : t.loading}>
      {message}{notice && <Row>{retry}</Row>}
    </SettingRow>
  </Section>;
  return <Section theme={theme} title={t.title}>
    <SettingRow theme={theme} compact={compact} title={t.triggers} description={t.help}>
      <Row>{draft.triggers.map((word) =>
        <Pressable key={word} accessibilityRole="button" accessibilityLabel={t.remove(word)} disabled={blocked}
          onPress={() => change({ triggers: draft.triggers.filter((value) => value !== word) })}
          style={({ pressed }) => ({
            maxWidth: "100%", flexDirection: "row", gap: 8, alignItems: "center", backgroundColor: colors.surface2,
            borderRadius: radius.control, minHeight: 32, paddingHorizontal: 10, opacity: pressed ? 0.6 : 1,
          })}>
          <Text style={{ color: colors.foreground, fontSize: font(theme, "sm"), flexShrink: 1 }}>{word}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "lg") }}>×</Text>
        </Pressable>)}</Row>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Field theme={theme} style={{ flex: 1, minWidth: 0 }} value={phrase} placeholder={t.placeholder} accessibilityLabel={t.placeholder}
          editable={!blocked} autoCapitalize="none" onChangeText={(text) => { setPhrase(text); setNotice(undefined); }} onSubmitEditing={add} />
        <ActionButton theme={theme} label={t.add} onPress={add} disabled={blocked || !input || Boolean(invalid)} />
      </View>
      {invalid ? <Text accessibilityLiveRegion="polite" style={{ ...hint, color: colors.statusDanger }}>{invalid}</Text>
        : <Text style={hint}>{example ? t.example(example) : t.empty}</Text>}
    </SettingRow>
    <SettingRow theme={theme} compact={compact} title={t.mode}>
      <Segmented<StyleRules["repeatMode"]> theme={theme} value={draft.repeatMode} disabled={blocked}
        options={([ "auto", "confirm", "off" ] as const).map((value) => ({ value, label: t[value] }))}
        onChange={(repeatMode) => change({ repeatMode })} />
      <Text style={hint}>{t.hints[draft.repeatMode]}</Text>
    </SettingRow>
    {draft.repeatMode !== "off" && <SettingRow theme={theme} compact={compact} title={t.count} description={t.window}
      control={<Segmented theme={theme} value={String(draft.threshold)} disabled={blocked}
        options={[2, 3, 4, 5].map((n) => ({ value: String(n), label: t.unit(n) }))} onChange={(value) => change({ threshold: Number(value) })} />} />}
    <SettingRow theme={theme} compact={compact}>
      {message}
      {dirty && !notice && <Text style={hint}>{t.dirty}</Text>}
      <Row>
        {notice === "conflict" || notice === "error" ? retry : <>
          <ActionButton theme={theme} label={busy ? t.saving : t.apply} variant="primary" disabled={blocked || !dirty || Boolean(invalid)} onPress={() => void save()} />
          {dirty && <ActionButton theme={theme} label={t.undo} disabled={blocked} onPress={() => { change(saved); setPhrase(""); }} />}
          <ActionButton theme={theme} variant="subtle" label={t.reset} disabled={blocked} onPress={() => { change(defaultStyleRules); setPhrase(""); }} />
        </>}
      </Row>
    </SettingRow>
  </Section>;
}
