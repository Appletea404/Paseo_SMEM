import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { MemoryPanel } from "./client/memory.tsx";
import { MemorySettingsScreen } from "./client/settings.tsx";
import { MemorySuggestionCard } from "./client/suggestion.tsx";
import { autoMemorySaved, autoMemorySavedV1, memorySuggestionItem } from "./shared/contracts.ts";

const savedLabel = "장기기억에 저장했습니다.";

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({ id: "shared-memory", title: "Shared memory DB", icon: "Brain", context: "agent", Component: MemoryPanel });
  client.addCommandCenterItem({ id: "open-shared-memory", title: "Configure shared memory DB", icon: "Brain", context: "agent", onSelect({ openPanel }) { openPanel("shared-memory"); } });
  client.addSettingsScreen({ id: "shared-memory-settings", title: "Shared Memory", icon: "Brain", Component: MemorySettingsScreen });
  client.addCommandCenterItem({
    id: "open-shared-memory-settings", title: "장기기억 설정 · Shared Memory", icon: "Brain", context: "global",
    onSelect() { client.openSettings("shared-memory-settings"); },
  });
  client.addTimelineRenderer({ ...autoMemorySavedV1, Component: ({ theme }) => <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 4 }}>{savedLabel}</Text> });
  client.addTimelineRenderer({
    ...autoMemorySaved,
    Component: ({ theme, item }) => <View style={{ paddingVertical: 4 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{savedLabel}</Text>
      <Text style={{ color: theme.colors.foreground }}>{item.data.text}</Text>
    </View>,
  });
  client.addTimelineRenderer({ ...memorySuggestionItem, Component: MemorySuggestionCard });
  return () => {};
}
