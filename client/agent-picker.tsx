import {
  type AgentRef, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps,
  useAgent, useAgents, useRpc, useSubscription,
} from "@getpaseo/plugin/client";
import { ComposerPill, FlatList, Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { attachAgent, hasParent, parentAgentLabel, preferencesChanged, type AttachResult, type Preferences } from "../shared/agents.ts";
import { ActionButton, Banner, Field, font } from "./controls.tsx";

const ko = {
  label: "에이전트 연결", heading: "기존 에이전트 연결", parent: "부모", search: "이름, 제공자 또는 모델 검색",
  empty: "이 워크스페이스에 연결할 수 있는 독립 에이전트가 없습니다.", noMatch: "검색 결과가 없습니다.",
  cancel: "취소", attach: "연결", attaching: "연결 중…", close: "닫기",
  attached: (title: string) => `‘${title}’ 연결을 완료했습니다. Subagents에서 대화를 이어갈 수 있습니다.`,
  errors: {
    disabled: "설정에서 에이전트 연결을 켜 주세요.", busy: "다른 연결이 진행 중입니다. 잠시 후 다시 시도해 주세요.",
    self: "현재 에이전트는 선택할 수 없습니다.", unavailable: "선택한 대화를 더 이상 사용할 수 없습니다.",
    workspace: "같은 워크스페이스의 에이전트만 연결할 수 있습니다.", alreadyAttached: "이미 부모가 있는 에이전트입니다.",
    cycle: "상위 에이전트를 자식으로 연결할 수 없습니다.", ancestor: "기존 부모 관계를 확인할 수 없습니다.",
    failed: "연결하지 못했습니다. 호스트의 Paseo CLI와 연결 상태를 확인해 주세요.",
    unverified: "연결 결과를 확인하지 못했습니다. 다시 시도하기 전에 Subagents를 확인해 주세요.",
  } satisfies Record<Exclude<AttachResult["status"], "attached">, string>,
};
const en: typeof ko = {
  label: "Attach Agent", heading: "Attach an existing agent", parent: "Parent", search: "Search name, provider or model",
  empty: "No independent agents are available in this workspace.", noMatch: "No matching agents.",
  cancel: "Cancel", attach: "Attach", attaching: "Attaching…", close: "Close",
  attached: (title) => `Attached “${title}”. Continue the conversation under Subagents.`,
  errors: {
    disabled: "Enable agent connections in settings.", busy: "Another connection is in progress. Try again shortly.",
    self: "Choose a different agent.", unavailable: "The selected conversation is no longer available.",
    workspace: "Choose an agent in the same workspace.", alreadyAttached: "This agent already has a parent.",
    cycle: "An ancestor cannot become a child.", ancestor: "Could not verify the existing parent chain.",
    failed: "Could not attach. Check the host’s Paseo CLI and connection.",
    unverified: "Could not verify the connection. Check Subagents before retrying.",
  },
};

export function AttachAgentPill({ agentId, workspaceId, openPopover }: PluginComposerPillItemProps) {
  const [options, setOptions] = useState<Preferences>();
  useSubscription(preferencesChanged, {}, setOptions);
  if (!options?.attachEnabled || !agentId || !workspaceId) return null;
  const t = options.english ? en : ko;
  return <ComposerPill icon="Link2" label={t.label} title={t.heading}
    onPress={() => openPopover((props) =>
      <AgentPicker {...props} agentId={agentId} workspaceId={workspaceId} options={options} />)} />;
}

type Props = PluginComposerPillPopoverProps & { options: Preferences };

function AgentPicker({ agentId, workspaceId, host, theme, layout, close, options }: Props) {
  const [query, setQuery] = useState("");
  const [selectedId, select] = useState<string>();
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const attach = useRpc(attachAgent);
  const mutation = useMutation({
    mutationFn: attach,
    onSuccess: ({ status }, { childId }) => {
      if (["alreadyAttached", "unavailable", "workspace", "cycle", "unverified"].includes(status)) {
        // The live list may lag a simultaneous change made on a different device.
        setUnavailable((ids) => [...ids, childId]);
        select(undefined);
      }
    },
  });
  const parent = useAgent(agentId, ({ title, provider, parentAgentId, labels }) => ({
    title: title?.trim() || provider, parentAgentId: parentAgentId || labels[parentAgentLabel],
  }));
  const term = query.trim().toLowerCase();
  const candidates = useAgents({
    hosts: [host.id],
    where: (a) => a.workspaceId === workspaceId && a.id !== agentId && a.id !== parent?.parentAgentId
      && !hasParent(a) && !a.background && !unavailable.includes(a.id)
      && (!term || [a.title, a.provider, a.model, a.id].some((value) => value?.toLowerCase().includes(term))),
    orderBy: options.order === "recent" ? ["lastActivityAt", "desc"]
      : (a, b) => (a.title?.trim() || a.provider).localeCompare(b.title?.trim() || b.provider, options.english ? "en" : "ko"),
  });
  const selected = candidates.find((ref) => ref.id === selectedId);
  const pending = mutation.isPending;
  const result = mutation.data;
  const t = options.english ? en : ko;
  const { colors } = theme;
  const error = mutation.isError ? t.errors.failed : result && result.status !== "attached" ? t.errors[result.status] : null;
  return <View style={{ padding: 14, gap: 10, width: layout.compact ? "100%" : 370, maxWidth: "100%", flexShrink: 1 }}>
    <View style={{ gap: 4 }}>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: font(theme, "lg"), fontWeight: "600" }}>{t.heading}</Text>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm") }}>{t.parent} · {parent?.title || agentId}</Text>
    </View>
    {result?.status === "attached" ? <Banner theme={theme} tone="success" text={t.attached(result.title)} /> : <>
      <Field theme={theme} value={query} editable={!pending} accessibilityLabel={t.search} placeholder={t.search}
        autoCapitalize="none" autoCorrect={false} onChangeText={(value) => {
          setQuery(value);
          select(undefined);
          mutation.reset();
        }} />
      {candidates.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: font(theme), paddingVertical: 14 }}>
        {term ? t.noMatch : t.empty}
      </Text> : <FlatList data={candidates} keyExtractor={(ref) => ref.key}
        keyboardShouldPersistTaps="handled" style={{ maxHeight: 224, flexShrink: 1 }}
        renderItem={({ item }) => <CandidateRow reference={item} theme={theme} selected={item.id === selectedId} disabled={pending}
          onSelect={() => { select(item.id); mutation.reset(); }} />} />}
      {error && <Banner theme={theme} tone="danger" text={error} />}
    </>}
    <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
      <ActionButton theme={theme} label={result?.status === "attached" ? t.close : t.cancel} disabled={pending} onPress={close} />
      {result?.status !== "attached" && <ActionButton theme={theme} label={pending ? t.attaching : t.attach} variant="primary"
        disabled={!selected || pending} onPress={() => selected && mutation.mutate({ parentId: agentId, childId: selected.id })} />}
    </View>
  </View>;
}

function CandidateRow({ reference, theme, selected, disabled, onSelect }: {
  reference: AgentRef; theme: Props["theme"]; selected: boolean; disabled: boolean; onSelect: () => void;
}) {
  const agent = useAgent(reference, ({ title, provider, model }) => ({ title, provider, model }));
  if (!agent) return null;
  const { colors } = theme;
  return <Pressable accessibilityRole="radio" accessibilityState={{ checked: selected, disabled }} aria-checked={selected} disabled={disabled}
    onPress={onSelect} style={({ pressed }) => ({
      padding: 10, marginBottom: 5, gap: 10, borderRadius: 9, borderWidth: 1, flexDirection: "row", alignItems: "center",
      borderColor: selected ? colors.accent : colors.border, backgroundColor: selected || pressed ? colors.surface2 : colors.surface1,
    })}>
    <ProviderIcon provider={agent.provider} size={18} color={colors.foreground} />
    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: font(theme), fontWeight: "600" }}>{agent.title?.trim() || agent.provider}</Text>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm") }}>
        {[agent.provider, agent.model, reference.id.slice(0, 8)].filter(Boolean).join(" · ")}
      </Text>
    </View>
    <Icon name={selected ? "CircleCheck" : "Circle"} size={17} color={selected ? colors.accent : colors.foregroundMuted} />
  </Pressable>;
}
