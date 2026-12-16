import { useRpc, useSettings, type PluginAgentPanelProps, type PluginHostProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { autoSettings, memoryStatus, setDatabase } from "../shared/contracts.ts";
import { preferences } from "../shared/agents.ts";
import { ActionButton, Banner, Divider, Field, Section, SettingRow, SwitchRow } from "./controls.tsx";

export type Language = "ko" | "en";

const ko = {
  pathTitle: "DB 파일",
  pathHint: "기억을 저장할 DB 파일의 전체 경로를 입력하고 DB 열기를 누르세요. 같은 경로를 쓰는 사람과 세션은 같은 기억을 공유합니다.",
  pathPlaceholder: "DB 파일 전체 경로",
  open: "DB 열기",
  configured: "DB 경로가 설정되었습니다.",
  alreadyConfigured: "DB 경로가 설정되어 있습니다.",
  notConfigured: "DB 경로가 설정되지 않았습니다.",
  error: (detail: string) => `오류: ${detail}`,
  autoLoading: "자동 기억 설정을 불러오는 중입니다.",
  autoFailed: "자동 기억 설정을 처리하지 못했습니다.",
  autoLearn: "자동 학습",
  autoLearnHint: "새 기억은 기본적으로 이 호스트의 모든 프로젝트에서 공유합니다. 범위를 제한하려면 ‘앞으로 이 프로젝트에서만’으로 요청을 시작해 주세요.",
  autoUse: "자동 재사용",
  autoUseHint: "대화를 시작하거나 에이전트를 다시 불러올 때 답변 스타일 최대 5개와 작업 선호·절차 합계 최대 5개를 전달합니다. 나머지는 검색할 수 있습니다.",
};

const en: typeof ko = {
  pathTitle: "Database file",
  pathHint: "Enter the full path of the memory database file and choose Open DB. People and sessions using the same path share the same memories.",
  pathPlaceholder: "Full database file path",
  open: "Open DB",
  configured: "The DB path has been set.",
  alreadyConfigured: "A DB path is set.",
  notConfigured: "No DB path is set.",
  error: (detail: string) => `Error: ${detail}`,
  autoLoading: "Loading automatic memory settings.",
  autoFailed: "Automatic memory settings could not be processed.",
  autoLearn: "Automatic learning",
  autoLearnHint: "New memories are shared across projects on this host by default. To limit a request, start with “From now on, in this project only” followed by a comma.",
  autoUse: "Automatic reuse",
  autoUseHint: "When you start or reopen a conversation, supported providers receive up to five styles and five preferences or procedures. Agents can search for more.",
};

const dictionaries = { ko, en };

type DatabaseSettingsProps = Pick<PluginHostProps, "theme" | "layout"> & {
  language?: Language; initialPath?: string; onChanged?: () => void; section?: "connection" | "automatic" | "both";
};

export function DatabaseSettings({ theme, layout, language = "ko", initialPath, onChanged, section = "both" }: DatabaseSettingsProps) {
  const configure = useRpc(setDatabase);
  const configureAuto = useRpc(autoSettings);
  const [path, setPath] = useState(initialPath ?? "");
  const [message, setMessage] = useState<{ kind: "configured" } | { kind: "error"; detail: string }>();
  const [automatic, setAutomatic] = useState<{ learn: boolean; use: boolean }>();
  const [autoError, setAutoError] = useState(false);
  const [saving, setSaving] = useState(false);
  const t = dictionaries[language];
  const muted = theme.colors.foregroundMuted;
  useEffect(() => { if (initialPath) setPath(initialPath); }, [initialPath]);
  useEffect(() => {
    if (section === "connection") return;
    let active = true;
    void configureAuto({}).then((settings) => { if (active) setAutomatic(settings); }, () => { if (active) setAutoError(true); });
    return () => { active = false; };
  }, [configureAuto, section]);
  async function toggleAuto(key: "learn" | "use") {
    if (!automatic || saving) return;
    setSaving(true);
    setAutoError(false);
    try { setAutomatic(await configureAuto({ [key]: !automatic[key] })); onChanged?.(); }
    catch { setAutoError(true); }
    finally { setSaving(false); }
  }
  const compact = layout.compact;
  return <>
    {section !== "automatic" && <SettingRow theme={theme} compact={compact} title={t.pathTitle} description={t.pathHint}>
      <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
        <Field theme={theme} value={path} onChangeText={setPath} placeholder={t.pathPlaceholder} style={{ flex: compact ? undefined : 1 }} />
        <ActionButton theme={theme} label={t.open} variant="primary" size="md" disabled={!path.trim()}
          onPress={() => void (async () => { try { await configure({ path }); setMessage({ kind: "configured" }); onChanged?.(); } catch (e) { setMessage({ kind: "error", detail: String(e) }); } })()} />
      </View>
      {message
        ? <Banner theme={theme} tone={message.kind === "error" ? "danger" : "success"} text={message.kind === "error" ? t.error(message.detail) : t.configured} />
        : <Text style={{ color: muted, fontSize: 13 }}>{initialPath ? t.alreadyConfigured : t.notConfigured}</Text>}
    </SettingRow>}
    {section === "both" && <Divider theme={theme} />}
    {section !== "connection" && !automatic && !autoError && <SettingRow theme={theme} compact={compact} description={t.autoLoading} />}
    {automatic && <>
      <SwitchRow theme={theme} compact={compact} title={t.autoLearn} description={t.autoLearnHint} value={automatic.learn} disabled={saving} onToggle={() => void toggleAuto("learn")} />
      <Divider theme={theme} />
      <SwitchRow theme={theme} compact={compact} title={t.autoUse} description={t.autoUseHint} value={automatic.use} disabled={saving} onToggle={() => void toggleAuto("use")} />
    </>}
    {autoError && <>
      {automatic && <Divider theme={theme} />}
      <SettingRow theme={theme} compact={compact}><Banner theme={theme} tone="danger" text={t.autoFailed} /></SettingRow>
    </>}
  </>;
}

export function MemoryPanel({ theme, layout }: PluginAgentPanelProps) {
  const status = useRpc(memoryStatus);
  const settings = useSettings(preferences);
  const language = settings.status === "ready" && settings.values.english ? "en" : "ko";
  const [initialPath, setInitialPath] = useState<string>();
  useEffect(() => {
    let active = true;
    void status({}).then((current) => { if (active && current.configuredPath) setInitialPath(current.configuredPath); }, () => {});
    return () => { active = false; };
  }, [status]);
  return <ScrollView style={{ backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 16 }}>
    <Section theme={theme}><DatabaseSettings theme={theme} layout={layout} language={language} initialPath={initialPath} /></Section>
  </ScrollView>;
}
