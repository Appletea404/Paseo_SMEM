import { useRpc, type PluginAgentPanelProps, type PluginHostProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { autoSettings, memoryStatus, setDatabase } from "../shared/contracts.ts";

type DatabaseSettingsProps = Pick<PluginHostProps, "theme" | "layout"> & { initialPath?: string; onChanged?: () => void };

export function DatabaseSettings({ theme, layout, initialPath, onChanged }: DatabaseSettingsProps) {
  const configure = useRpc(setDatabase);
  const configureAuto = useRpc(autoSettings);
  const [path, setPath] = useState(initialPath ?? "");
  const [message, setMessage] = useState<string>();
  const [automatic, setAutomatic] = useState<{ learn: boolean; use: boolean }>();
  const [autoError, setAutoError] = useState(false);
  const [saving, setSaving] = useState(false);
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
    <Text style={{ color }}>운영 DB의 절대 경로를 지정해 주세요. 지정 후 열립니다.</Text>
    <TextInput value={path} onChangeText={setPath} placeholder="DB 절대 경로" placeholderTextColor={color} style={{ color, borderWidth: 1, borderColor: color, padding: 8 }} />
    <Pressable onPress={() => void (async () => { try { await configure({ path }); setMessage("DB 경로가 설정되었습니다."); onChanged?.(); } catch (e) { setMessage(`오류: ${String(e)}`); } })()}><Text style={{ color }}>DB 열기</Text></Pressable>
    <Text style={{ color }}>{message ?? (initialPath ? "DB 경로가 설정되어 있습니다." : "DB 경로가 설정되지 않았습니다.")}</Text>
    {!automatic && !autoError && <Text style={{ color }}>자동 메모리 설정을 불러오는 중입니다.</Text>}
    {automatic && <>
      <Pressable accessibilityRole="switch" accessibilityState={{ checked: automatic.learn, disabled: saving }} disabled={saving} onPress={() => void toggleAuto("learn")}><Text style={{ color }}>자동 학습 {automatic.learn ? "켜짐" : "꺼짐"}</Text></Pressable>
      <Pressable accessibilityRole="switch" accessibilityState={{ checked: automatic.use, disabled: saving }} disabled={saving} onPress={() => void toggleAuto("use")}><Text style={{ color }}>자동 재사용 {automatic.use ? "켜짐" : "꺼짐"}</Text></Pressable>
    </>}
    {autoError && <Text style={{ color }}>자동 메모리 설정을 처리하지 못했습니다.</Text>}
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
