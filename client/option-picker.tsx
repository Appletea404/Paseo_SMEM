import type { PluginHostProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ActionButton, Field, font, radius } from "./controls.tsx";

const SEARCH_THRESHOLD = 8;

export type PickerOption = { value: string; label: string; description?: string; provider?: string; disabled?: boolean };

type Props = Pick<PluginHostProps, "theme"> & {
  title: string;
  value: string;
  options: readonly PickerOption[];
  labels: { placeholder: string; search: string; noMatch: string; close: string };
  disabled?: boolean;
  onSelect: (value: string) => void;
};

export function OptionPicker({ theme, title, value, options, labels, disabled, onSelect }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { colors } = theme;
  const current = options.find((option) => option.value === value);
  // A saved value missing from the list is still shown by its ID.
  const text = current?.label ?? (value || labels.placeholder);
  const term = query.trim().toLowerCase();
  const matches = term ? options.filter((option) => [option.label, option.value, option.description].some((part) => part?.toLowerCase().includes(term))) : options;
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={`${title}: ${text}`} accessibilityState={{ disabled: Boolean(disabled), expanded: open }}
      disabled={disabled} onPress={() => { setQuery(""); setOpen(true); }}
      style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", gap: 8, minHeight: 34, paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.control,
        borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}>
      {current?.provider && <ProviderIcon provider={current.provider} size={16} color={colors.foreground} />}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: current || value ? colors.foreground : colors.foregroundMuted, fontSize: font(theme) }}>{text}</Text>
      <Icon name="ChevronDown" size={16} color={colors.foregroundMuted} />
    </Pressable>
    <Modal title={title} open={open} onOpenChange={setOpen}>
      <Modal.Content scrollable={false}>
        {options.length > SEARCH_THRESHOLD && <Field theme={theme} value={query} accessibilityLabel={labels.search} placeholder={labels.search}
          autoCapitalize="none" autoCorrect={false} onChangeText={setQuery} />}
        {matches.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: font(theme), paddingVertical: 14 }}>{labels.noMatch}</Text>
          : <FlatList data={matches} keyExtractor={(option) => `option:${option.value}`}
            keyboardShouldPersistTaps="handled" style={{ maxHeight: 320, flexShrink: 1 }}
            renderItem={({ item }) => <OptionRow option={item} theme={theme} selected={item.value === value} disabled={Boolean(disabled || item.disabled)}
              onPress={() => { setOpen(false); if (item.value !== value) onSelect(item.value); }} />} />}
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <ActionButton theme={theme} label={labels.close} onPress={() => setOpen(false)} />
        </View>
      </Modal.Content>
    </Modal>
  </>;
}

function OptionRow({ option, theme, selected, disabled, onPress }: {
  option: PickerOption; theme: Props["theme"]; selected: boolean; disabled: boolean; onPress: () => void;
}) {
  const { colors } = theme;
  return <Pressable accessibilityRole="radio" accessibilityState={{ checked: selected, disabled }} aria-checked={selected} disabled={disabled}
    onPress={onPress} style={({ pressed }) => ({
      padding: 10, marginBottom: 5, gap: 10, borderRadius: 9, borderWidth: 1, flexDirection: "row", alignItems: "center", opacity: disabled ? 0.45 : 1,
      borderColor: selected ? colors.accent : colors.border, backgroundColor: selected || pressed ? colors.surface2 : colors.surface1,
    })}>
    {option.provider && <ProviderIcon provider={option.provider} size={18} color={colors.foreground} />}
    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: font(theme), fontWeight: "600" }}>{option.label}</Text>
      {option.description && <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm") }}>{option.description}</Text>}
    </View>
    <Icon name={selected ? "CircleCheck" : "Circle"} size={17} color={selected ? colors.accent : colors.foregroundMuted} />
  </Pressable>;
}
