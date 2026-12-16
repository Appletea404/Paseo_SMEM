import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { AttachAgentPill } from "./client/agent-picker.tsx";
import { MemoryPanel } from "./client/memory.tsx";
import { MemorySettingsScreen } from "./client/settings.tsx";
import { MemorySuggestionCard } from "./client/suggestion.tsx";
import { autoMemorySaved, autoMemorySavedV1, memorySuggestionItem } from "./shared/contracts.ts";

const savedLabel = "장기기억에 저장했습니다.";
const savedScope = { host: "이 호스트의 모든 프로젝트", project: "이 프로젝트만", workspace: "이 워크스페이스만" };

export default function contribute(client: PluginClientContext) {
  client.addComposerPillItem({ id: "attach-agent", title: "에이전트 연결", Component: AttachAgentPill });
  client.addWorkspacePanel({ id: "shared-memory", title: "Shared memory DB", icon: "Brain", context: "agent", Component: MemoryPanel });
  client.addCommandCenterItem({ id: "open-shared-memory", title: "Configure shared memory DB", icon: "Brain", context: "agent", onSelect({ openPanel }) { openPanel("shared-memory"); } });
  client.addSettingsScreen({ id: "shared-memory-settings", title: "Shared Memory & Agents", icon: "Brain", Component: MemorySettingsScreen });
  client.addCommandCenterItem({
    id: "open-shared-memory-settings", title: "장기기억 설정 · 에이전트 연결 · Shared Memory & Agents", icon: "Brain", context: "global",
    onSelect() { client.openSettings("shared-memory-settings"); },
  });
  client.addTimelineRenderer({ ...autoMemorySavedV1, Component: ({ theme }) => <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 4 }}>{savedLabel}</Text> });
  client.addTimelineRenderer({
    ...autoMemorySaved,
    Component: ({ theme, item }) => <View style={{ paddingVertical: 4 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{savedLabel}{item.data.scope && ` · ${savedScope[item.data.scope]}`}</Text>
      <Text style={{ color: theme.colors.foreground }}>{item.data.text}</Text>
    </View>,
  });
  client.addTimelineRenderer({ ...memorySuggestionItem, Component: MemorySuggestionCard });
  return () => {};
}
