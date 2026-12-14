import type { PluginHostProps, SettingsState } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { preferences, Preferences } from "../shared/agents.ts";
import { ActionButton, Banner, font, Row, Section, Segmented, SettingRow, SwitchRow } from "./controls.tsx";

export type SharedSettings = SettingsState<typeof preferences.schema>;

const ko = {
  loading: "공통 설정을 불러오고 있습니다.",
  unavailable: "공통 설정을 불러오지 못했습니다. 기존 기억 설정은 그대로 유지됩니다.",
  invalid: "공통 설정을 읽을 수 없습니다. 초기화하면 언어와 에이전트 연결 옵션만 기본값으로 돌아갑니다.",
  conflict: "설정을 저장하지 못했습니다. 최신 설정을 불러온 뒤 다시 시도해 주세요.",
  reload: "다시 불러오기", reset: "공통 설정 초기화",
  title: "에이전트 연결", enabled: "기존 에이전트 연결 허용",
  hint: "입력창 위에 ‘에이전트 연결’ 버튼을 표시합니다. 끄면 새 연결이 중지되며 기존 관계는 유지됩니다.",
  sort: "목록 정렬", recent: "최근 활동순", name: "이름순",
  where: "이 호스트의 모든 대화에 적용됩니다. 기억 DB가 없어도 연결할 수 있습니다.",
  guide: "연결 방법",
  steps: [
    ["부모 탭 선택", "부모로 사용할 대화에서 입력창 위의 ‘에이전트 연결’을 누르세요."],
    ["대상 선택", "같은 워크스페이스의 독립 에이전트를 이름, 제공자 또는 모델로 검색하고 ‘연결’을 누르세요."],
    ["대화 이어가기", "부모 탭의 Subagents에서 기존 대화를 열 수 있습니다. 연결을 풀려면 해당 에이전트의 Detach를 선택하세요."],
  ],
  memory: "연결 후 장기기억",
  detail: "자식 대화는 자동 학습에서 제외됩니다. 새로 열린 자식 세션에는 저장된 스타일도 자동으로 전달되지 않습니다.",
  archive: "부모를 보관하면 연결된 자식도 함께 보관될 수 있습니다.",
};
const en: typeof ko = {
  loading: "Loading shared settings…", unavailable: "Could not load shared settings. Memory settings are unchanged.",
  invalid: "Shared settings are invalid. Reset restores only the language and agent options.",
  conflict: "Could not save. Reload the latest settings and try again.",
  reload: "Reload", reset: "Reset shared settings",
  title: "Agent connections", enabled: "Allow attaching existing agents",
  hint: "Show Attach Agent above the composer. Turning it off stops new connections and keeps existing ones.",
  sort: "Sort agents", recent: "Recent activity", name: "Name",
  where: "Applies to every conversation on this host. Attaching agents works without a memory database.",
  guide: "How to attach an agent",
  steps: [
    ["Choose the parent", "Open a conversation and select Attach Agent above the composer."],
    ["Select an agent", "Find an independent agent in this workspace by name, provider or model, then select Attach."],
    ["Continue the conversation", "Open the existing conversation under Subagents. To remove the connection, choose Detach for that agent."],
  ],
  memory: "Memory after attaching",
  detail: "Automatic learning excludes child conversations. Newly opened child sessions also skip automatic style delivery.",
  archive: "Archiving a parent can archive its children as well.",
};

type Props = { theme: PluginHostProps["theme"]; settings: SharedSettings };

export function SettingsFeedback({ theme, settings }: Props) {
  const t = settings.status === "ready" && settings.values.english ? en : ko;
  if (settings.status === "loading") return <Text style={{ color: theme.colors.foregroundMuted }}>{t.loading}</Text>;
  if (settings.status === "ready" && !settings.saveError) return null;
  const message = settings.status === "invalid" ? t.invalid : settings.status === "error" ? t.unavailable : t.conflict;
  return <View style={{ gap: 8 }}>
    <Banner theme={theme} tone="warning" text={message} />
    <Row>
      <ActionButton theme={theme} label={t.reload} disabled={settings.saving} onPress={() => void settings.reload()} />
      {settings.status === "invalid" && <ActionButton theme={theme} label={t.reset} disabled={settings.saving} onPress={() => void settings.reset()} />}
    </Row>
  </View>;
}

export function AgentSettings({ theme, settings, compact }: Props & { compact: boolean }) {
  if (settings.status !== "ready") return null;
  const { values, saving, revision } = settings;
  const t = values.english ? en : ko;
  const { colors } = theme;
  function update(patch: Partial<Preferences>) {
    void settings.save({ ...values, ...patch }, revision);
  }
  return <>
    <Section theme={theme} title={t.title}>
      <SwitchRow theme={theme} compact={compact} title={t.enabled} description={t.hint}
        value={values.attachEnabled} disabled={saving} onToggle={() => update({ attachEnabled: !values.attachEnabled })} />
      <SettingRow theme={theme} compact={compact} title={t.sort} description={t.where}
        control={<Segmented<Preferences["order"]> theme={theme} disabled={saving || !values.attachEnabled} value={values.order}
          options={[{ value: "recent", label: t.recent }, { value: "name", label: t.name }]}
          onChange={(order) => update({ order })} />} />
    </Section>
    <Section theme={theme} title={t.guide}>
      {t.steps.map(([title, detail], index) => <SettingRow key={index} theme={theme} compact={compact}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
          <View style={{ padding: 8, borderRadius: 9, backgroundColor: colors.surface2 }}>
            <Icon name={["MessagesSquare", "Link2", "GitBranch"][index]!} size={17} color={colors.foreground} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <Text style={{ color: colors.foreground, fontSize: font(theme), fontWeight: "600" }}>{title}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm"), lineHeight: font(theme, "sm") + 6 }}>{detail}</Text>
          </View>
        </View>
      </SettingRow>)}
      <SettingRow theme={theme} compact={compact} title={t.memory} description={t.detail}>
        <Banner theme={theme} tone="warning" text={t.archive} />
      </SettingRow>
    </Section>
  </>;
}
