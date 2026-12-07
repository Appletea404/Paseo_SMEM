import { useRpc, type PluginAgentPanelProps, type PluginHostProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { autoSettings, memoryStatus, setDatabase } from "../shared/contracts.ts";

export type Language = "ko" | "en";

const ko = {
  pathHint: "운영 DB의 절대 경로를 지정해 주세요. 지정 후 열립니다.",
  pathPlaceholder: "DB 절대 경로",
  open: "DB 열기",
  configured: "DB 경로가 설정되었습니다.",
  alreadyConfigured: "DB 경로가 설정되어 있습니다.",
  notConfigured: "DB 경로가 설정되지 않았습니다.",
  error: (detail: string) => `오류: ${detail}`,
  autoLoading: "자동 메모리 설정을 불러오는 중입니다.",
  autoFailed: "자동 메모리 설정을 처리하지 못했습니다.",
  autoLearn: (on: boolean) => `자동 학습 ${on ? "켜짐" : "꺼짐"}`,
  autoUse: (on: boolean) => `자동 재사용 ${on ? "켜짐" : "꺼짐"}`,
};

const en: typeof ko = {
  pathHint: "Enter the absolute path of the operational database. It opens after you set it.",
  pathPlaceholder: "Absolute DB path",
  open: "Open DB",
  configured: "The DB path has been set.",
  alreadyConfigured: "A DB path is set.",
  notConfigured: "No DB path is set.",
  error: (detail: string) => `Error: ${detail}`,
  autoLoading: "Loading automatic memory settings.",
  autoFailed: "Automatic memory settings could not be processed.",
  autoLearn: (on: boolean) => `Automatic learning ${on ? "on" : "off"}`,
  autoUse: (on: boolean) => `Automatic reuse ${on ? "on" : "off"}`,
};

const dictionaries = { ko, en };

type DatabaseSettingsProps = Pick<PluginHostProps, "theme" | "layout"> & { language?: Language; initialPath?: string; onChanged?: () => void };

export function DatabaseSettings({ theme, layout, language = "ko", initialPath, onChanged }: DatabaseSettingsProps) {
  const configure = useRpc(setDatabase);
  const configureAuto = useRpc(autoSettings);
  const [path, setPath] = useState(initialPath ?? "");
  const [message, setMessage] = useState<{ kind: "configured" } | { kind: "error"; detail: string }>();
  const [automatic, setAutomatic] = useState<{ learn: boolean; use: boolean }>();
  const [autoError, setAutoError] = useState(false);
  const [saving, setSaving] = useState(false);
  const t = dictionaries[language];
  const color = theme.colors.foreground;
  useEffect(() => { if (initialPath) setPath(initialPath); }, [initialPath]);
  useEffect(() => {
    let active = true;
    void configureAuto({}).then((settings) => { if (active) setAutomatic(settings); }, () => { if (active) setAutoError(true); });
    return () => { active = false; };
  }, [configureAuto]);
  async function toggleAuto(key: "learn" | "use") {
    if (!automatic || saving) return;
    setSaving(true);
    setAutoError(false);
    try { setAutomatic(await configureAuto({ [key]: !automatic[key] })); onChanged?.(); }
    catch { setAutoError(true); }
    finally { setSaving(false); }
  }
  return <View style={{ gap: layout.compact ? 8 : 12 }}>
    <Text style={{ color }}>{t.pathHint}</Text>
    <TextInput value={path} onChangeText={setPath} placeholder={t.pathPlaceholder} placeholderTextColor={color} style={{ color, borderWidth: 1, borderColor: color, padding: 8 }} />
    <Pressable onPress={() => void (async () => { try { await configure({ path }); setMessage({ kind: "configured" }); onChanged?.(); } catch (e) { setMessage({ kind: "error", detail: String(e) }); } })()}><Text style={{ color }}>{t.open}</Text></Pressable>
    <Text style={{ color }}>{message ? message.kind === "error" ? t.error(message.detail) : t.configured : initialPath ? t.alreadyConfigured : t.notConfigured}</Text>
    {!automatic && !autoError && <Text style={{ color }}>{t.autoLoading}</Text>}
    {automatic && <>
      <Pressable accessibilityRole="switch" accessibilityState={{ checked: automatic.learn, disabled: saving }} disabled={saving} onPress={() => void toggleAuto("learn")}><Text style={{ color }}>{t.autoLearn(automatic.learn)}</Text></Pressable>
      <Pressable accessibilityRole="switch" accessibilityState={{ checked: automatic.use, disabled: saving }} disabled={saving} onPress={() => void toggleAuto("use")}><Text style={{ color }}>{t.autoUse(automatic.use)}</Text></Pressable>
    </>}
    {autoError && <Text style={{ color }}>{t.autoFailed}</Text>}
  </View>;
}

export function MemoryPanel({ theme, layout }: PluginAgentPanelProps) {
  const status = useRpc(memoryStatus);
  const [initialPath, setInitialPath] = useState<string>();
  useEffect(() => {
    let active = true;
    void status({}).then((current) => { if (active && current.configuredPath) setInitialPath(current.configuredPath); }, () => {});
    return () => { active = false; };
  }, [status]);
  return <ScrollView style={{ backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 16, gap: layout.compact ? 8 : 12 }}>
    <DatabaseSettings theme={theme} layout={layout} initialPath={initialPath} />
  </ScrollView>;
}
