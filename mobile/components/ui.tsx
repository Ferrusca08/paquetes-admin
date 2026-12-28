/**
 * UrbantIA UI kit — shared building blocks for every screen.
 *
 * Principles: 44pt+ touch targets, pressed feedback within ~120ms (scale +
 * haptic), motion that respects the OS "reduce motion" setting, semantic
 * tokens from lib/theme, Feather icons only (no emoji as icons).
 */
import { ReactNode, createContext, forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useRef, useState, type ComponentRef } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Dimensions,
  ScrollView,
  ScrollViewProps,
  NativeScrollEvent,
  NativeSyntheticEvent,
  Animated,
  Easing,
  Image,
  Keyboard,
  Platform,
  Pressable,
  PressableProps,
  StyleProp,
  StyleSheet,
  Text,
  TextInput,
  TextInputProps,
  View,
  ViewStyle,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import type { BottomTabBarProps } from 'expo-router/tabs';
import { colors, fonts, fontSize, motion, radius, shadow, spacing } from '../lib/theme';
import { GlassView, isLiquidGlassAvailable, isGlassEffectAPIAvailable } from 'expo-glass-effect';

/**
 * iOS 26+ Liquid Glass. Everywhere else (Android, older iOS, web) the
 * components below keep their current solid/translucent look.
 */
export const LIQUID_GLASS = (() => {
  if (Platform.OS !== 'ios') return false;
  try {
    return isLiquidGlassAvailable() && isGlassEffectAPIAvailable();
  } catch {
    return false;
  }
})();

export type IconName = keyof typeof Feather.glyphMap;

// ─── Motion helpers ────────────────────────────────────────────────────────

let reduceMotion = false;
export const isReduceMotion = () => reduceMotion;
AccessibilityInfo.isReduceMotionEnabled?.().then((v) => (reduceMotion = !!v)).catch(() => {});
AccessibilityInfo.addEventListener?.('reduceMotionChanged', (v) => (reduceMotion = !!v));

export function haptic(kind: 'light' | 'medium' | 'success' | 'warning' | 'error' | 'select' = 'light') {
  if (Platform.OS === 'web') return;
  try {
    if (kind === 'select') Haptics.selectionAsync();
    else if (kind === 'success') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    else if (kind === 'warning') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    else if (kind === 'error') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    else Haptics.impactAsync(kind === 'medium' ? Haptics.ImpactFeedbackStyle.Medium : Haptics.ImpactFeedbackStyle.Light);
  } catch {
    /* haptics unavailable */
  }
}

/** Fade + rise on mount; `index` staggers lists. Static when reduce-motion is on. */
export function FadeIn({ children, index = 0, style }: { children: ReactNode; index?: number; style?: StyleProp<ViewStyle> }) {
  const v = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;
  useEffect(() => {
    if (reduceMotion) return;
    Animated.timing(v, {
      toValue: 1,
      duration: motion.enter,
      delay: Math.min(index, 8) * motion.stagger,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: Platform.OS !== 'web',
    }).start();
  }, []);
  return (
    <Animated.View
      style={[
        style,
        { opacity: v, transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }) }] },
      ]}
    >
      {children}
    </Animated.View>
  );
}

/** Pressable with a subtle scale-down and optional haptic. Never shifts layout. */
export function PressableScale({
  children,
  style,
  onPress,
  hapticKind = 'light',
  scaleTo = 0.97,
  disabled,
  ...rest
}: PressableProps & { style?: StyleProp<ViewStyle>; hapticKind?: Parameters<typeof haptic>[0] | null; scaleTo?: number; children: ReactNode }) {
  const s = useRef(new Animated.Value(1)).current;
  const to = (val: number) =>
    Animated.timing(s, { toValue: val, duration: motion.press, useNativeDriver: Platform.OS !== 'web' }).start();
  return (
    <Pressable
      {...rest}
      disabled={disabled}
      onPressIn={() => !reduceMotion && to(scaleTo)}
      onPressOut={() => to(1)}
      onPress={(e) => {
        if (hapticKind) haptic(hapticKind);
        onPress?.(e);
      }}
    >
      <Animated.View style={[style, { transform: [{ scale: s }] }]}>{children}</Animated.View>
    </Pressable>
  );
}

// ─── Typography ────────────────────────────────────────────────────────────

export function Title({ children, style, size = 'xl', color = colors.text }: { children: ReactNode; style?: any; size?: keyof typeof fontSize; color?: string }) {
  return (
    <Text style={[{ fontFamily: fonts.display, fontSize: fontSize[size], color, letterSpacing: -0.4 }, style]} accessibilityRole="header">
      {children}
    </Text>
  );
}

// ─── Buttons ───────────────────────────────────────────────────────────────

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'ink';
export function Button({
  title,
  onPress,
  variant = 'primary',
  icon,
  loading,
  disabled,
  style,
  size = 'lg',
  accessibilityLabel,
}: {
  title: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  icon?: IconName;
  loading?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  size?: 'md' | 'lg';
  accessibilityLabel?: string;
}) {
  const v = BTN[variant];
  const isDisabled = disabled || loading;
  return (
    <PressableScale
      onPress={onPress}
      disabled={isDisabled}
      hapticKind={variant === 'danger' ? 'warning' : 'light'}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled: !!isDisabled, busy: !!loading }}
      style={[
        styles.btn,
        { minHeight: size === 'lg' ? 52 : 44, backgroundColor: v.bg, borderColor: v.border },
        isDisabled && styles.btnDisabled,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={v.fg} />
      ) : (
        <>
          {icon ? <Feather name={icon} size={18} color={v.fg} accessibilityElementsHidden importantForAccessibility="no" /> : null}
          <Text style={[styles.btnText, { color: v.fg, fontSize: size === 'lg' ? fontSize.base : fontSize.sm }]}>{title}</Text>
        </>
      )}
    </PressableScale>
  );
}
const BTN: Record<ButtonVariant, { bg: string; fg: string; border: string }> = {
  primary: { bg: colors.primary, fg: colors.white, border: colors.primary },
  ink: { bg: colors.ink, fg: colors.white, border: colors.ink },
  secondary: { bg: colors.primaryLight, fg: colors.primaryDark, border: colors.primaryLight },
  ghost: { bg: 'transparent', fg: colors.gray700, border: colors.gray200 },
  danger: { bg: colors.errorLight, fg: '#C4262B', border: colors.errorLight },
};

export function IconButton({
  icon,
  onPress,
  label,
  tone = 'light',
  badge,
}: {
  icon: IconName;
  onPress?: () => void;
  label: string;
  tone?: 'light' | 'glass';
  badge?: boolean;
}) {
  return (
    <PressableScale
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      style={[styles.iconBtn, tone === 'glass' ? styles.iconBtnGlass : styles.iconBtnLight]}
    >
      <Feather name={icon} size={20} color={tone === 'glass' ? colors.ink : colors.gray800} />
      {badge ? <View style={styles.iconBtnDot} /> : null}
    </PressableScale>
  );
}

// ─── Surfaces ──────────────────────────────────────────────────────────────

export function Card({ children, style, padded = true }: { children: ReactNode; style?: StyleProp<ViewStyle>; padded?: boolean }) {
  return <View style={[styles.card, padded && { padding: spacing.md }, style]}>{children}</View>;
}

export function SectionHeader({ title, action, onAction }: { title: string; action?: string; onAction?: () => void }) {
  return (
    <View style={styles.sectionHeader}>
      <Text style={styles.sectionTitle} accessibilityRole="header">{title}</Text>
      {action ? (
        <Pressable onPress={onAction} hitSlop={10} accessibilityRole="button" style={styles.sectionAction}>
          <Text style={styles.sectionActionText}>{action}</Text>
          <Feather name="chevron-right" size={16} color={colors.primary} />
        </Pressable>
      ) : null}
    </View>
  );
}

export function IconBubble({ icon, color = colors.primary, bg = colors.primaryLight, size = 40 }: { icon: IconName; color?: string; bg?: string; size?: number }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.32, backgroundColor: bg, alignItems: 'center', justifyContent: 'center' }}>
      <Feather name={icon} size={Math.round(size * 0.47)} color={color} />
    </View>
  );
}

export function Badge({ label, color, bg, icon }: { label: string; color: string; bg: string; icon?: IconName }) {
  return (
    <View style={[styles.badge, { backgroundColor: bg }]}>
      {icon ? <Feather name={icon} size={12} color={color} /> : <View style={[styles.badgeDot, { backgroundColor: color }]} />}
      <Text style={[styles.badgeText, { color }]} numberOfLines={1}>{label}</Text>
    </View>
  );
}

export function ListItem({
  icon,
  iconColor,
  iconBg,
  title,
  subtitle,
  right,
  onPress,
  accessibilityLabel,
}: {
  icon?: IconName;
  iconColor?: string;
  iconBg?: string;
  title: string;
  subtitle?: string;
  right?: ReactNode;
  onPress?: () => void;
  accessibilityLabel?: string;
}) {
  const body = (
    <>
      {icon ? <IconBubble icon={icon} color={iconColor} bg={iconBg} /> : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.liTitle} numberOfLines={1}>{title}</Text>
        {subtitle ? <Text style={styles.liSub} numberOfLines={2}>{subtitle}</Text> : null}
      </View>
      {right}
      {onPress ? <Feather name="chevron-right" size={18} color={colors.gray400} /> : null}
    </>
  );
  if (!onPress) return <View style={styles.li}>{body}</View>;
  return (
    <PressableScale onPress={onPress} style={styles.li} scaleTo={0.985} accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? title}>
      {body}
    </PressableScale>
  );
}

export function EmptyState({ icon, title, text, action, onAction }: { icon: IconName; title: string; text?: string; action?: string; onAction?: () => void }) {
  return (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Feather name={icon} size={28} color={colors.primary} />
      </View>
      <Text style={styles.emptyTitle}>{title}</Text>
      {text ? <Text style={styles.emptyText}>{text}</Text> : null}
      {action ? <Button title={action} onPress={onAction} variant="secondary" size="md" style={{ marginTop: spacing.md, alignSelf: 'center', paddingHorizontal: spacing.lg }} /> : null}
    </View>
  );
}

/** Pulsing placeholder block shown while content loads (avoids spinners + layout shift). */
export function Skeleton({ height = 16, width = '100%', radius: r = 8, style }: { height?: number; width?: number | `${number}%`; radius?: number; style?: StyleProp<ViewStyle> }) {
  const v = useRef(new Animated.Value(0.5)).current;
  useEffect(() => {
    if (reduceMotion) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(v, { toValue: 1, duration: 700, useNativeDriver: Platform.OS !== 'web' }),
        Animated.timing(v, { toValue: 0.5, duration: 700, useNativeDriver: Platform.OS !== 'web' }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, []);
  return <Animated.View style={[{ height, width, borderRadius: r, backgroundColor: colors.gray200, opacity: v }, style]} />;
}

export function SkeletonList({ rows = 4 }: { rows?: number }) {
  return (
    <View style={{ gap: spacing.sm }} accessibilityLabel="Cargando" accessibilityRole="progressbar">
      {Array.from({ length: rows }).map((_, i) => (
        <View key={i} style={[styles.li, { gap: 12 }]}>
          <Skeleton width={40} height={40} radius={13} />
          <View style={{ flex: 1, gap: 8 }}>
            <Skeleton width="60%" height={14} />
            <Skeleton width="40%" height={12} />
          </View>
        </View>
      ))}
    </View>
  );
}

// ─── Forms ─────────────────────────────────────────────────────────────────

export function Field({
  label,
  helper,
  error,
  icon,
  right,
  style,
  ...input
}: TextInputProps & { label: string; helper?: string; error?: string; icon?: IconName; right?: ReactNode; ref?: any }) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={style as any}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <View style={[styles.fieldBox, focused && styles.fieldFocused, !!error && styles.fieldError]}>
        {icon ? <Feather name={icon} size={18} color={focused ? colors.primary : colors.gray400} /> : null}
        <TextInput
          placeholderTextColor={colors.gray400}
          {...input}
          accessibilityLabel={label}
          onFocus={(e) => {
            setFocused(true);
            input.onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            input.onBlur?.(e);
          }}
          style={styles.fieldInput}
        />
        {right}
      </View>
      {error ? (
        <Text style={styles.fieldErrorText} accessibilityLiveRegion="polite">{error}</Text>
      ) : helper ? (
        <Text style={styles.fieldHelper}>{helper}</Text>
      ) : null}
    </View>
  );
}

export function Segmented<T extends string>({ options, value, onChange }: { options: { value: T; label: string; count?: number }[]; value: T; onChange: (v: T) => void }) {
  // Four options don't fit in equal parts on a small phone: each takes what its text needs.
  const tight = options.length > 3;
  return (
    <View style={[styles.seg, tight && { gap: 0 }]} accessibilityRole="tablist">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable
            key={o.value}
            onPress={() => {
              if (!on) haptic('select');
              onChange(o.value);
            }}
            style={[styles.segBtn, tight && styles.segTight, on && styles.segOn]}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
          >
            <Text style={[styles.segText, tight && { fontSize: fontSize.sm }, on && styles.segTextOn]} numberOfLines={1}>{o.label}</Text>
            {o.count != null && o.count > 0 ? (
              <View style={[styles.segCount, on && { backgroundColor: colors.primary }]}>
                <Text style={[styles.segCountText, on && { color: colors.white }]}>{o.count}</Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function Chip({ label, selected, onPress, icon }: { label: string; selected?: boolean; onPress?: () => void; icon?: IconName }) {
  return (
    <Pressable
      onPress={() => {
        haptic('select');
        onPress?.();
      }}
      style={[styles.chip, selected && styles.chipOn]}
      accessibilityRole="button"
      accessibilityState={{ selected: !!selected }}
    >
      {icon ? <Feather name={icon} size={14} color={selected ? colors.primaryDark : colors.gray600} /> : null}
      <Text style={[styles.chipText, selected && styles.chipTextOn]}>{label}</Text>
    </Pressable>
  );
}

// ─── Hero header (sky) ─────────────────────────────────────────────────────

/** The building of the website, at the visitor's time of day. Ink text reads on all three skies. */
const SKIES = {
  day: { from: '#C6DEF8', img: require('../assets/edificio-dia.webp') },
  dusk: { from: '#F9D3B4', img: require('../assets/edificio-tarde.webp') },
  night: { from: '#9DB1E6', img: require('../assets/edificio-noche.webp') },
} as const;
const skyNow = () => {
  const h = new Date().getHours();
  return h >= 6 && h < 17 ? SKIES.day : h >= 17 && h < 20 ? SKIES.dusk : SKIES.night;
};

export function HeroHeader({
  eyebrow,
  title,
  subtitle,
  right,
  children,
}: {
  eyebrow?: string;
  title: string;
  subtitle?: string;
  right?: ReactNode;
  children?: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  // Android doesn't re-size a percentage-sized Svg when the hero grows after
  // its content loads, so draw it at the measured pixel size instead.
  const [size, setSize] = useState({ w: 0, h: 0 });
  const sky = skyNow();
  return (
    <View
      style={[styles.hero, { paddingTop: insets.top + spacing.md }]}
      onLayout={(e) => {
        const { width: w, height: h } = e.nativeEvent.layout;
        if (Math.abs(w - size.w) > 0.5 || Math.abs(h - size.h) > 0.5) setSize({ w, h });
      }}
    >
      {size.w > 0 ? (
        <Svg style={StyleSheet.absoluteFill} width={size.w} height={size.h} pointerEvents="none">
          <Defs>
            <LinearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor={sky.from} />
              <Stop offset="1" stopColor={colors.background} />
            </LinearGradient>
          </Defs>
          <Rect width="100%" height="100%" fill="url(#sky)" />
        </Svg>
      ) : null}
      <Image source={sky.img} style={[styles.heroImg, { top: insets.top + 10 }]} resizeMode="contain" accessibilityElementsHidden importantForAccessibility="no" />
      <View style={styles.heroTop}>
        <View style={{ flex: 1, minWidth: 0 }}>
          {eyebrow ? <Text style={styles.heroEyebrow} numberOfLines={1}>{eyebrow}</Text> : null}
          <Title color={colors.ink} size="xl" style={styles.heroTitle}>{title}</Title>
          {subtitle ? <Text style={styles.heroSub} numberOfLines={3}>{subtitle}</Text> : null}
        </View>
        {right}
      </View>
      {children}
    </View>
  );
}

/** Large-title page header for tab screens (safe-area aware). */
export function PageHeader({ title, subtitle, right, flush }: { title: string; subtitle?: string; right?: ReactNode; flush?: boolean }) {
  const insets = useSafeAreaInsets();
  // flush: used as the first child of an already-padded ScrollView.
  return (
    <View style={{ paddingTop: insets.top + (flush ? 0 : spacing.md), paddingHorizontal: flush ? 0 : spacing.md, paddingBottom: spacing.sm, flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Title size="xl" style={{ fontSize: 28 }}>{title}</Title>
        {subtitle ? <Text style={{ fontSize: fontSize.sm, color: colors.textMuted, marginTop: 4 }} numberOfLines={2}>{subtitle}</Text> : null}
      </View>
      {right}
    </View>
  );
}

/** Stat tile for use on the hero. */
export function GlassStat({ icon, value, label, onPress }: { icon: IconName; value: string | number; label: string; onPress?: () => void }) {
  return (
    <View style={{ flex: 1 }}>
    <PressableScale onPress={onPress} disabled={!onPress} style={styles.glass} accessibilityRole={onPress ? 'button' : undefined} accessibilityLabel={`${label}: ${value}`}>
      <Feather name={icon} size={17} color={colors.primary} />
      <Text style={styles.glassValue} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
      <Text style={styles.glassLabel} numberOfLines={1}>{label}</Text>
    </PressableScale>
    </View>
  );
}

// ─── Tab bar (floating) ────────────────────────────────────────────────────

/**
 * Floating tab bar. `visible` lists the route names to show, in order —
 * hidden routes (href:null, detail screens) are simply left out.
 */
export function FloatingTabBar({ state, descriptors, emitter, navigateToTab, visible }: BottomTabBarProps & { visible: string[] }) {
  const insets = useSafeAreaInsets();
  const routes = visible
    .map((name) => state.routes.find((r) => r.name === name))
    .filter(Boolean) as typeof state.routes;
  const current = state.routes[state.index]?.name;
  return (
    <View style={[styles.tabWrap, { paddingBottom: Math.max(insets.bottom, 10) }]} pointerEvents="box-none">
      <View style={[styles.tabBar, LIQUID_GLASS && styles.tabBarLiquid]} accessibilityRole="tablist">
        {LIQUID_GLASS && (
          <GlassView glassEffectStyle="regular" isInteractive style={[StyleSheet.absoluteFill, { borderRadius: 28 }]} />
        )}
        {routes.map((route) => {
          const { options } = descriptors[route.key];
          const focused = current === route.name;
          const label = (options.tabBarLabel as string) ?? options.title ?? route.name;
          const icon = (options as any).tabIcon as IconName;
          return (
            <Pressable
              key={route.key}
              onPress={() => {
                const e = emitter.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
                if (!focused && !e.defaultPrevented) {
                  haptic('select');
                  navigateToTab(route.key);
                }
              }}
              style={styles.tabItem}
              accessibilityRole="tab"
              accessibilityState={{ selected: focused }}
              accessibilityLabel={label}
            >
              <View style={[styles.tabPill, focused && (LIQUID_GLASS ? styles.tabPillOnLiquid : styles.tabPillOn)]}>
                <Feather name={icon ?? 'circle'} size={20} color={focused ? colors.primary : colors.gray400} />
              </View>
              <Text style={[styles.tabLabel, focused && styles.tabLabelOn]} numberOfLines={1}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** Extra room for something floating over the end of the tabs (the assistant button). */
export const BottomSpace = createContext(0);

/**
 * Bottom padding so scroll content clears the tab bar. With native tabs the
 * bar is part of the safe area (iOS liquid glass floats over the content), so
 * the bottom inset already includes it; add a little breathing room.
 */
export function useTabBarSpace() {
  const insets = useSafeAreaInsets();
  return Math.max(insets.bottom, 10) + 24 + useContext(BottomSpace);
}

/**
 * Height of the on-screen keyboard (0 when hidden).
 * Android in SDK 54+ is always edge-to-edge, so the window no longer shrinks
 * when the keyboard opens; add this as bottom padding to a ScrollView's
 * content so the fields underneath can still be scrolled into view.
 */
export function useKeyboardHeight() {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const s = Keyboard.addListener(showEvt, (e) => setHeight(e.endCoordinates.height));
    const h = Keyboard.addListener(hideEvt, () => setHeight(0));
    return () => {
      s.remove();
      h.remove();
    };
  }, []);
  return height;
}

/**
 * For bottom sheets inside a Modal: lifts the sheet above the keyboard and caps
 * its scroll area so the sheet's header stays on screen.
 */
export function useSheetKeyboard() {
  const kb = useKeyboardHeight();
  const winH = Dimensions.get('window').height;
  return {
    kb,
    sheetStyle: kb > 0 ? { paddingBottom: kb + spacing.md } : null,
    /** Scroll area height: the normal cap, or what's left above the keyboard. */
    maxHeight: (normal: number) => (kb > 0 ? Math.max(160, Math.min(normal, winH - kb - 200)) : normal),
  };
}

/**
 * ScrollView that never lets the keyboard cover the field being typed in.
 *
 * Use it instead of ScrollView on every screen or sheet with inputs. When the
 * keyboard opens — or the user taps another field while it is open — it
 * measures the focused input and scrolls just enough to show it (plus a
 * margin) above the keyboard. It also pads the content by the keyboard height
 * so the last fields can scroll up. Pure JS: works in Expo Go, iOS and Android
 * (edge-to-edge, where the window no longer resizes for the keyboard).
 *
 * Inside a bottom sheet that already lifts itself by the keyboard height, pass
 * keyboardPadding={false} to avoid padding twice.
 */
export const KeyboardAwareScrollView = forwardRef<
  ComponentRef<typeof ScrollView>,
  ScrollViewProps & { keyboardPadding?: boolean; children?: ReactNode }
>(function KeyboardAwareScrollView({ keyboardPadding = true, contentContainerStyle, onScroll, onTouchEndCapture, children, ...rest }, ref) {
  const inner = useRef<ComponentRef<typeof ScrollView>>(null);
  useImperativeHandle(ref, () => inner.current as ComponentRef<typeof ScrollView>);
  const offset = useRef(0);
  const kbTop = useRef<number | null>(null);
  const [kb, setKb] = useState(0);

  const ensureVisible = useCallback(() => {
    const top = kbTop.current;
    const input = TextInput.State.currentlyFocusedInput?.() as any;
    if (top == null || !input?.measureInWindow || !inner.current) return;
    input.measureInWindow((_x: number, y: number, _w: number, h: number) => {
      const margin = 24;
      const overlap = y + h + margin - top;
      if (overlap > 0) inner.current?.scrollTo({ y: offset.current + overlap, animated: true });
      else if (y < 0) inner.current?.scrollTo({ y: Math.max(0, offset.current + y - margin), animated: true });
    });
  }, []);

  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const timers: ReturnType<typeof setTimeout>[] = [];
    const s1 = Keyboard.addListener(showEvt, (e) => {
      const h = e.endCoordinates.height;
      const screenY = e.endCoordinates.screenY;
      kbTop.current = screenY > 0 ? screenY : Dimensions.get('window').height - h;
      setKb(h);
      // Wait for the padding/sheet to lay out (iOS fires before the animation).
      timers.push(setTimeout(ensureVisible, Platform.OS === 'ios' ? 280 : 80));
    });
    // iOS: the keyboard height can change (QuickType bar, emoji keyboard).
    const s2 = Keyboard.addListener('keyboardDidShow', (e) => {
      if (Platform.OS !== 'ios') return;
      kbTop.current = e.endCoordinates.screenY;
      ensureVisible();
    });
    const s3 = Keyboard.addListener(hideEvt, () => {
      kbTop.current = null;
      setKb(0);
    });
    return () => {
      s1.remove();
      s2.remove();
      s3.remove();
      timers.forEach(clearTimeout);
    };
  }, [ensureVisible]);

  return (
    <ScrollView
      ref={inner}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      scrollEventThrottle={16}
      {...rest}
      contentContainerStyle={[contentContainerStyle, keyboardPadding && kb > 0 && { paddingBottom: kb + spacing.xl }]}
      onScroll={(e: NativeSyntheticEvent<NativeScrollEvent>) => {
        offset.current = e.nativeEvent.contentOffset.y;
        onScroll?.(e);
      }}
      // Tapping another field while the keyboard is already open.
      onTouchEndCapture={(e) => {
        if (kbTop.current != null) setTimeout(ensureVisible, 250);
        onTouchEndCapture?.(e);
      }}
    >
      {children}
    </ScrollView>
  );
});

// ─── Styles ────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  btn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderRadius: radius.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
  },
  btnDisabled: { opacity: 0.45 },
  btnText: { fontWeight: '700' },

  iconBtn: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  iconBtnLight: { backgroundColor: colors.white, borderWidth: 1, borderColor: colors.gray200 },
  iconBtnGlass: { backgroundColor: 'rgba(255,255,255,0.85)' },
  iconBtnDot: { position: 'absolute', top: 10, right: 11, width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent, borderWidth: 1.5, borderColor: colors.ink },

  card: { backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.gray100, ...shadow.card },

  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: spacing.lg, marginBottom: spacing.sm },
  sectionTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text },
  sectionAction: { flexDirection: 'row', alignItems: 'center', minHeight: 32 },
  sectionActionText: { fontSize: fontSize.sm, fontWeight: '600', color: colors.primary },

  badge: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 9, paddingVertical: 4, borderRadius: radius.full, alignSelf: 'flex-start' },
  badgeDot: { width: 6, height: 6, borderRadius: 3 },
  badgeText: { fontSize: fontSize.xs, fontWeight: '700' },

  li: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.gray100,
    padding: 14,
    minHeight: 68,
    ...shadow.card,
  },
  liTitle: { fontSize: fontSize.base, fontWeight: '600', color: colors.text },
  liSub: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },

  empty: { alignItems: 'center', paddingVertical: spacing.xl, paddingHorizontal: spacing.lg },
  emptyIcon: { width: 64, height: 64, borderRadius: 22, backgroundColor: colors.primaryLight, alignItems: 'center', justifyContent: 'center', marginBottom: spacing.md },
  emptyTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text, textAlign: 'center' },
  emptyText: { fontSize: fontSize.base, color: colors.textMuted, textAlign: 'center', marginTop: 6, lineHeight: 21, maxWidth: 300 },

  fieldLabel: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray700, marginBottom: 6 },
  fieldBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 52,
    paddingHorizontal: 14,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.gray200,
    backgroundColor: colors.white,
  },
  fieldFocused: { borderColor: colors.primary, backgroundColor: '#FBFCFF' },
  fieldError: { borderColor: colors.error },
  fieldInput: { flex: 1, fontSize: 16, color: colors.text, paddingVertical: 12 },
  fieldHelper: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 6 },
  fieldErrorText: { fontSize: fontSize.sm, color: '#C4262B', marginTop: 6, fontWeight: '600' },

  seg: { flexDirection: 'row', backgroundColor: colors.gray100, borderRadius: radius.md, padding: 4, gap: 4 },
  segBtn: { flex: 1, minHeight: 44, borderRadius: 9, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 6, paddingHorizontal: 8 },
  segTight: { flexGrow: 1, flexShrink: 1, flexBasis: 'auto', paddingHorizontal: 6, gap: 4 },
  segOn: { backgroundColor: colors.white, ...shadow.card },
  segText: { fontSize: fontSize.sm + 1, fontWeight: '600', color: colors.gray500 },
  segTextOn: { color: colors.text },
  segCount: { minWidth: 20, height: 20, paddingHorizontal: 6, borderRadius: 10, backgroundColor: colors.gray200, alignItems: 'center', justifyContent: 'center' },
  segCountText: { fontSize: 11, fontWeight: '800', color: colors.gray600 },

  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.gray200,
    backgroundColor: colors.white,
  },
  chipOn: { backgroundColor: colors.primaryLight, borderColor: colors.primary },
  chipText: { fontSize: fontSize.sm + 1, color: colors.gray700, fontWeight: '500' },
  chipTextOn: { color: colors.primaryDark, fontWeight: '700' },

  hero: { backgroundColor: colors.background, paddingHorizontal: spacing.md, paddingBottom: spacing.sm, overflow: 'hidden' },
  heroImg: { position: 'absolute', right: -46, width: 262, height: 194 },
  heroTop: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm, minHeight: 158, paddingRight: 0 },
  heroEyebrow: { fontSize: fontSize.base, color: '#34496A', fontWeight: '600', marginBottom: 2 },
  heroTitle: { fontSize: 32, lineHeight: 36, letterSpacing: -0.8, maxWidth: 190 },
  heroSub: { fontSize: fontSize.sm + 1, lineHeight: 19, color: '#34496A', marginTop: 6, maxWidth: 150 },

  glass: { backgroundColor: colors.white, borderRadius: radius.lg, padding: 12, minHeight: 88, ...shadow.card },
  glassValue: { fontFamily: fonts.display, fontSize: 23, color: colors.ink, marginTop: 6 },
  glassLabel: { fontSize: 12.5, color: colors.gray600, fontWeight: '600', marginTop: 1 },

  tabWrap: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: 12 },
  tabBar: {
    flexDirection: 'row',
    backgroundColor: colors.white,
    borderRadius: 24,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderWidth: 1,
    borderColor: colors.gray100,
    ...shadow.raised,
  },
  tabBarLiquid: {
    backgroundColor: 'transparent',
    borderWidth: 0,
    borderRadius: 28,
    shadowOpacity: 0,
    elevation: 0,
  },
  tabItem: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 52, gap: 2 },
  tabPill: { width: 48, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  tabPillOn: { backgroundColor: colors.primaryLight },
  tabPillOnLiquid: { backgroundColor: 'rgba(37,99,235,0.14)' },
  tabLabel: { fontSize: 11, fontWeight: '600', color: colors.gray500 },
  tabLabelOn: { color: colors.primary, fontWeight: '700' },
});
