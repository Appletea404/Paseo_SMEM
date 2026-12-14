import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Children, isValidElement, useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo, Platform, Pressable, Text, TextInput, View, type TextInputProps } from "react-native";

type Theme = PluginHostProps["theme"];
export function font(theme: Theme, size: "sm" | "base" | "lg" = "base") {
  const sizes = (theme as Theme & { fontSize?: Partial<Record<typeof size, number>> }).fontSize;
  return sizes?.[size] ?? { sm: 13, base: 14, lg: 18 }[size];
}

export const radius = { card: 12, control: 8, segment: 6, badge: 6, track: 12, knob: 9 } as const;

function pressOpacity(pressed: boolean, disabled?: boolean) {
  return disabled ? 0.45 : pressed ? 0.75 : 1;
}

export function Divider({ theme }: { theme: Theme }) {
  return <View style={{ height: 1, backgroundColor: theme.colors.border }} />;
}

export function Section({ theme, title, trailing, children }: { theme: Theme; title?: string; trailing?: ReactNode; children: ReactNode }) {
  const { colors } = theme;
  const items = Children.toArray(children);
  return <View>
    {(title !== undefined || trailing !== undefined) && <View style={{
      flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 2, marginBottom: 8,
    }}>
      {title !== undefined && <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm"), fontWeight: "600", flexShrink: 1 }}>{title}</Text>}
      {trailing !== undefined && <View style={{ flexShrink: 0 }}>{trailing}</View>}
    </View>}
    <View style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: radius.card, overflow: "hidden" }}>
      {items.flatMap((child, index) => index === 0 ? [child] : [<Divider key={`divider:${isValidElement(child) ? String(child.key) : index}`} theme={theme} />, child])}
    </View>
  </View>;
}

type SettingRowProps = { theme: Theme; compact?: boolean; title?: string; description?: string; control?: ReactNode; stack?: boolean; children?: ReactNode };

export function SettingRow({ theme, compact, title, description, control, stack = true, children }: SettingRowProps) {
  const { colors } = theme;
  const stacked = Boolean(compact && stack);
  return <View style={{ paddingHorizontal: compact ? 14 : 18, paddingVertical: 14, gap: 10 }}>
    {(title || description || control) && <View style={{
      flexDirection: stacked ? "column" : "row", alignItems: stacked ? "stretch" : "center", justifyContent: "space-between", gap: stacked ? 10 : 16,
    }}>
      {(title || description) && <View style={{ flex: stacked ? undefined : 1, minWidth: 0, gap: 2 }}>
        {title && <Text style={{ color: colors.foreground, fontSize: font(theme), fontWeight: "600" }}>{title}</Text>}
        {description && <Text style={{ color: colors.foregroundMuted, fontSize: font(theme, "sm"), lineHeight: font(theme, "sm") + 6 }}>{description}</Text>}
      </View>}
      {control !== undefined && <View style={{ flexShrink: stack ? 1 : 0, maxWidth: "100%" }}>{control}</View>}
    </View>}
    {children !== undefined && <View style={{ gap: 8 }}>{children}</View>}
  </View>;
}

type ToggleSwitchProps = { theme: Theme; value: boolean; onToggle: () => void; disabled?: boolean; accessibilityLabel?: string };

export function ToggleSwitch({ theme, value, onToggle, disabled, accessibilityLabel }: ToggleSwitchProps) {
  const { colors } = theme;
  return <Pressable accessibilityRole="switch" accessibilityState={{ checked: value, disabled: Boolean(disabled) }} accessibilityLabel={accessibilityLabel}
    aria-checked={value} disabled={disabled} hitSlop={8} onPress={onToggle}>
    {({ pressed }) => <View style={{
      width: 40, height: 24, borderRadius: radius.track, borderWidth: 1, paddingHorizontal: 2, flexDirection: "row", alignItems: "center",
      justifyContent: value ? "flex-end" : "flex-start", backgroundColor: value ? colors.accent : colors.surface2, borderColor: value ? colors.accent : colors.border,
      opacity: pressOpacity(pressed, disabled),
    }}>
      <View style={{
        width: 18, height: 18, borderRadius: radius.knob, borderWidth: 1,
        backgroundColor: value ? colors.accentForeground : colors.surface0, borderColor: value ? colors.accentForeground : colors.border,
      }} />
    </View>}
  </Pressable>;
}

type SwitchRowProps = { theme: Theme; compact?: boolean; title: string; description?: string; value: boolean; onToggle: () => void; disabled?: boolean };

export function SwitchRow({ theme, compact, title, description, value, onToggle, disabled }: SwitchRowProps) {
  return <SettingRow theme={theme} compact={compact} title={title} description={description} stack={false}
    control={<ToggleSwitch theme={theme} value={value} onToggle={onToggle} disabled={disabled} accessibilityLabel={title} />} />;
}

type SegmentedProps<V extends string> = { theme: Theme; value?: V; options: readonly { value: V; label: string }[]; onChange: (value: V) => void; disabled?: boolean };

export function Segmented<V extends string>({ theme, value, options, onChange, disabled }: SegmentedProps<V>) {
  const { colors } = theme;
  return <View style={{
    flexDirection: "row", flexWrap: "wrap", alignSelf: "flex-start", maxWidth: "100%", backgroundColor: colors.surface2,
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.control, padding: 3, gap: 2,
  }}>
    {options.map((option) => {
      const selected = option.value === value;
      return <Pressable key={option.value} accessibilityRole="button" accessibilityState={{ disabled: Boolean(disabled), selected }}
        aria-pressed={selected} disabled={disabled} onPress={() => onChange(option.value)}
        style={({ pressed }) => ({
          borderRadius: radius.segment, minHeight: 32, paddingHorizontal: 9, paddingVertical: 5, justifyContent: "center", alignItems: "center",
          borderWidth: 1, borderColor: selected ? colors.border : colors.surface2, backgroundColor: selected ? colors.surface0 : undefined,
          opacity: pressOpacity(pressed, disabled),
        })}>
        <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: font(theme, "sm"), fontWeight: selected ? "600" : undefined }}>{option.label}</Text>
      </Pressable>;
    })}
  </View>;
}

type ActionButtonProps = {
  theme: Theme; label: string; onPress: () => void;
  variant?: "secondary" | "primary" | "danger" | "subtle"; size?: "md" | "sm"; selected?: boolean; disabled?: boolean;
};

export function ActionButton({ theme, label, onPress, variant = "secondary", size = "md", selected, disabled }: ActionButtonProps) {
  const { colors } = theme;
  const kind = selected ? "primary" : variant;
  const look = kind === "primary" ? { backgroundColor: colors.accent, borderColor: colors.accent, borderWidth: 1, color: colors.accentForeground }
    : kind === "danger" ? { backgroundColor: colors.surface0, borderColor: colors.statusDanger, borderWidth: 1, color: colors.statusDanger }
    : kind === "subtle" ? { backgroundColor: undefined, borderColor: undefined, borderWidth: 0, color: colors.foregroundMuted }
    : { backgroundColor: colors.surface0, borderColor: colors.border, borderWidth: 1, color: colors.foreground };
  const small = size === "sm";
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled: Boolean(disabled), selected: Boolean(selected) }} disabled={disabled} onPress={onPress}
    hitSlop={small ? 6 : undefined}
    style={({ pressed }) => ({
      backgroundColor: look.backgroundColor, borderColor: look.borderColor, borderWidth: look.borderWidth, borderRadius: radius.control,
      minHeight: small ? 28 : 34, paddingHorizontal: small ? 10 : 14, paddingVertical: small ? 4 : 6,
      justifyContent: "center", alignItems: "center", maxWidth: "100%", flexShrink: 1, opacity: pressOpacity(pressed, disabled),
    })}>
    <Text style={{ color: look.color, fontSize: font(theme, "sm"), fontWeight: "500" }}>{label}</Text>
  </Pressable>;
}

export function Badge({ theme, label, tone = "neutral", singleLine }: { theme: Theme; label: string; tone?: "neutral" | "accent"; singleLine?: boolean }) {
  const { colors } = theme;
  const accent = tone === "accent";
  return <View accessible accessibilityLabel={label} style={{
    borderRadius: radius.badge, paddingHorizontal: 8, paddingVertical: 2, maxWidth: "100%", flexShrink: 1, overflow: "hidden",
    backgroundColor: accent ? colors.surface0 : colors.surface2, borderWidth: accent ? 1 : 0, borderColor: accent ? colors.accent : undefined,
  }}>
    <Text numberOfLines={singleLine ? 1 : undefined} ellipsizeMode={singleLine ? "middle" : undefined}
      style={{ color: accent ? colors.foreground : colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
  </View>;
}

export function Field({ theme, multiline, style, ...rest }: TextInputProps & { theme: Theme }) {
  const { colors } = theme;
  return <TextInput {...rest} multiline={multiline} placeholderTextColor={colors.foregroundMuted}
    style={[{
      borderRadius: radius.control, minHeight: multiline ? 72 : 34, paddingHorizontal: 12, paddingVertical: multiline ? 10 : 7,
      borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: font(theme),
    }, style]} />;
}

export function Banner({ theme, tone, text }: { theme: Theme; tone: "success" | "warning" | "danger"; text: string }) {
  const { colors } = theme;
  const borderColor = tone === "success" ? colors.statusSuccess : tone === "warning" ? colors.statusWarning : colors.statusDanger;
  useEffect(() => {
    if (Platform.OS !== "ios" || !text) return;
    try { AccessibilityInfo?.announceForAccessibility?.(text); } catch {}
  }, [text]);
  return <View accessible accessibilityRole={tone === "danger" ? "alert" : undefined} accessibilityLiveRegion={tone === "danger" ? "assertive" : "polite"} aria-live={tone === "danger" ? "assertive" : "polite"}
    style={{ borderRadius: radius.control, backgroundColor: colors.surface0, borderWidth: 1, borderColor, paddingHorizontal: 12, paddingVertical: 8 }}>
    <Text style={{ color: colors.foreground, fontSize: 13 }}>{text}</Text>
  </View>;
}

type DisclosureProps = { theme: Theme; compact?: boolean; title: string; showLabel: string; hideLabel: string; children: ReactNode };

export function Disclosure({ theme, compact, title, showLabel, hideLabel, children }: DisclosureProps) {
  const [open, setOpen] = useState(false);
  const toggle = <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} hitSlop={6} onPress={() => setOpen(!open)}
    style={({ pressed }) => ({
      borderRadius: radius.control, minHeight: 28, paddingHorizontal: 10, paddingVertical: 4, justifyContent: "center", alignItems: "center", opacity: pressOpacity(pressed),
    })}>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "500" }}>{open ? hideLabel : showLabel}</Text>
  </Pressable>;
  return <SettingRow theme={theme} compact={compact} title={title} control={toggle} stack={false}>{open ? children : undefined}</SettingRow>;
}

type KeyValueItem = { key: string; label: string; value: string; color?: string };

export function KeyValueList({ theme, compact, items }: { theme: Theme; compact?: boolean; items: readonly KeyValueItem[] }) {
  const { colors } = theme;
  return <View style={{ gap: 8 }}>
    {items.map((item) => <View key={item.key} style={compact ? { flexDirection: "column", gap: 2 } : { flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
      <Text style={{ width: compact ? undefined : 104, color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>{item.label}</Text>
      <Text style={{ flex: compact ? undefined : 1, minWidth: 0, color: item.color ?? colors.foreground, fontSize: 13, lineHeight: 19 }}>{item.value}</Text>
    </View>)}
  </View>;
}

export function Row({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>{children}</View>;
}
