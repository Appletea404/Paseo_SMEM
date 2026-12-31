import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { AttachAgentPill } from "./client/agent-picker.tsx";
import { MemoryPanel } from "./client/memory.tsx";
import { MemoryChangeCard } from "./client/memory-change.tsx";
import { RecapPill } from "./client/recap-pill.tsx";
import { MemorySettingsScreen } from "./client/settings.tsx";
import { MemorySuggestionCard } from "./client/suggestion.tsx";
import { autoMemorySaved, autoMemorySavedV1, memoryChangeItem, memorySuggestionItem } from "./shared/contracts.ts";
import { RECAP_REQUEST_PREFIX, recapSavedItem, recapSettings } from "./shared/recaps.ts";

const savedLabel = "장기기억에 저장했습니다.";
const savedScope = { host: "이 호스트의 모든 프로젝트", project: "이 프로젝트만", workspace: "이 워크스페이스만" };
const recapSavedLabel = "작업 요약을 저장했습니다.";
const recapOrigin = { manual: "직접 저장", agent: "AI 요약" };

export default function contribute(client: PluginClientContext) {
  client.addComposerPillItem({ id: "attach-agent", title: "에이전트 연결", Component: AttachAgentPill });
  client.addComposerPillItem({ id: "recap-archive", title: "요약 후 보관", Component: RecapPill });
  client.addWorkspacePanel({ id: "shared-memory", title: "Shared memory DB", icon: "Brain", context: "agent", Component: MemoryPanel });
  client.addCommandCenterItem({ id: "open-shared-memory", title: "Configure shared memory DB", icon: "Brain", context: "agent", onSelect({ openPanel }) { openPanel("shared-memory"); } });
  client.addSettingsScreen({ id: "shared-memory-settings", title: "Shared Memory & Agents", icon: "Brain", Component: MemorySettingsScreen });
  client.addCommandCenterItem({
    id: "open-shared-memory-settings", title: "장기기억 설정 · 에이전트 연결 · Shared Memory & Agents", icon: "Brain", context: "global",
    onSelect() { client.openSettings("shared-memory-settings"); },
  });
  client.addSlashCommand({
    name: "recap",
    description: "현재 대화의 작업 맥락을 요약해 저장합니다 (작업 요약 Opt-in 켜짐 시)",
    argumentHint: "[초점]",
    context: "agent",
    async onSubmit({ agent, args, paseo, rpc, openSettings }) {
      const current = await rpc(recapSettings, {}).catch(() => null);
      if (!current?.enabled) {
        openSettings("shared-memory-settings");
        return;
      }
      const focus = args.trim();
      const prompt = focus
        ? `이 대화의 작업 맥락을 '${focus}' 중심으로 간결하게 정리해 memory_recap_save 도구로 저장해 주세요. 비밀정보·토큰·이메일·절대경로는 제외해 주세요.`
        : "이 대화의 작업 맥락(목표, 핵심 결정사항, 변경 요약, 남은 할 일)을 간결하게 정리해 memory_recap_save 도구로 저장해 주세요. 비밀정보·토큰·이메일·절대경로는 제외해 주세요.";
      const messageId = `${RECAP_REQUEST_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        await paseo.agents.ref(agent.id).send(prompt, { activeTurnBehavior: "queue", messageId });
      } catch {
        throw new Error("요약 요청을 보내지 못했습니다. 이미 전송됐을 수 있으니 대화를 확인한 뒤 다시 시도해 주세요.");
      }
    },
  });
  client.addTimelineRenderer({ ...autoMemorySavedV1, Component: ({ theme }) => <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingVertical: 4 }}>{savedLabel}</Text> });
  client.addTimelineRenderer({
    ...autoMemorySaved,
    Component: ({ theme, item }) => <View style={{ paddingVertical: 4 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{savedLabel}{item.data.scope && ` · ${savedScope[item.data.scope]}`}</Text>
      <Text style={{ color: theme.colors.foreground }}>{item.data.text}</Text>
    </View>,
  });
  client.addTimelineRenderer({
    ...recapSavedItem,
    Component: ({ theme, item }) => <View style={{ paddingVertical: 4, gap: 2 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {recapSavedLabel} · {savedScope[item.data.scope]} · {recapOrigin[item.data.origin]}
      </Text>
      <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{item.data.title}</Text>
      <Text numberOfLines={3} style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{item.data.summary}</Text>
    </View>,
  });
  client.addTimelineRenderer({ ...memorySuggestionItem, Component: MemorySuggestionCard });
  client.addTimelineRenderer({
    ...memoryChangeItem,
    Component: ({ theme, layout, item }) => <MemoryChangeCard theme={theme} compact={layout.compact} requestId={item.data.requestId} />,
  });
  return () => {};
}
