import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { StyleGroup, StyleOverlap } from "../shared/contracts.ts";
import { ActionButton, Badge, Banner, font, radius, Row } from "./controls.tsx";
import type { Language } from "./memory.tsx";

const ko = {
  groups: { ending: "말끝", speech: "말투", language: "답변 언어", length: "답변 분량", format: "답변 형식", order: "설명 순서", tone: "어조" } satisfies Record<StyleGroup, string>,
  scopes: { project: "이 프로젝트", workspace: "이 워크스페이스", host: "이 호스트 전체" },
  title: (names: string) => `${names} 설정이 겹칩니다`,
  current: "기존 스타일", proposed: "새 스타일", keep: "기존 유지", use: "새 스타일 사용",
  hint: "선택하기 전까지 기존 스타일을 유지합니다.",
  local: "새 스타일을 선택해도 다른 작업 공간의 호스트 기본값은 바뀌지 않습니다.",
  host: "이 호스트의 기본값을 바꿉니다. 프로젝트·워크스페이스의 개별 설정은 유지됩니다.",
  changed: "저장된 스타일이 바뀌었습니다. 최신 문구를 다시 확인해 주세요.",
};
const en: typeof ko = {
  groups: { ending: "Sentence ending", speech: "Formality", language: "Language", length: "Length", format: "Format", order: "Order", tone: "Tone" },
  scopes: { project: "This project", workspace: "This workspace", host: "Entire host" },
  title: (names) => `Overlapping styles · ${names}`,
  current: "Current style", proposed: "New style", keep: "Keep current", use: "Use new style",
  hint: "The current style stays in use until you choose.",
  local: "Choosing the new style leaves the host default unchanged elsewhere.",
  host: "This changes the host default. Project and workspace overrides stay in place.",
  changed: "The saved style changed. Review the latest wording before choosing.",
};

type Props = Pick<PluginHostProps, "theme"> & {
  compact: boolean; language: Language; overlap: StyleOverlap; text: string; scope: string;
  busy: boolean; changed?: boolean; onKeep: () => void; onUse: () => void;
  editLabel?: string; onEdit?: () => void;
};

export function StyleComparison({ theme, compact, language, overlap, text, scope, busy, changed, onKeep, onUse, editLabel, onEdit }: Props) {
  const t = language === "en" ? en : ko;
  const { colors } = theme;
  const groups = [...new Set(overlap.existing.flatMap((item) => item.groups))];
  const hint = scope === "host" ? t.host : overlap.existing.some((item) => item.scope === "host") ? t.local : t.hint;
  function panel(proposed: boolean, label: string, entries: { text: string; scope: string }[]) {
    return <View style={{
      flexGrow: compact ? 0 : 1, flexBasis: compact ? "auto" : 190, width: compact ? "100%" : undefined,
      minWidth: 0, gap: 8, padding: 12,
      borderRadius: radius.control, borderWidth: 1, borderColor: proposed ? colors.accent : colors.border,
      backgroundColor: colors.surface0,
    }}>
      <Text style={{ color: colors.foreground, fontSize: font(theme), fontWeight: "600" }}>{label}</Text>
      {entries.map((entry, index) => <View key={index} style={{ gap: 6 }}>
        <Row><Badge theme={theme} label={t.scopes[entry.scope as keyof typeof t.scopes] ?? entry.scope} /></Row>
        <Text selectable style={{ color: colors.foreground, fontSize: font(theme), lineHeight: 21 }}>{entry.text}</Text>
      </View>)}
    </View>;
  }
  return <View style={{ gap: 10 }}>
    <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: font(theme), fontWeight: "600" }}>
      {t.title(groups.map((group) => t.groups[group]).join(" · "))}
    </Text>
    {changed && <Banner theme={theme} tone="warning" text={t.changed} />}
    <View style={{ flexDirection: compact ? "column" : "row", flexWrap: compact ? "nowrap" : "wrap", gap: 8 }}>
      {panel(false, t.current, overlap.existing)}
      {panel(true, t.proposed, [{ text, scope }])}
    </View>
    <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm"), lineHeight: 19 }}>{hint}</Text>
    <Row>
      <ActionButton theme={theme} variant="secondary" size="md" label={t.keep} disabled={busy} onPress={onKeep} />
      <ActionButton theme={theme} variant="primary" size="md" label={t.use} disabled={busy} onPress={onUse} />
      {editLabel && onEdit && <ActionButton theme={theme} variant="subtle" size="sm" label={editLabel} disabled={busy} onPress={onEdit} />}
    </Row>
  </View>;
}
