/**
 * Flow pieces: what makes a task obvious without instructions.
 *
 * - BigAction: a home-screen button named after the situation ("Llegó un paquete").
 * - ActionBar: the one next step, always at thumb reach, and what is missing to take it.
 * - Done: full-screen confirmation that also offers the most likely next step.
 * - More: optional details, folded, with their current value in sight.
 */
import { ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Animated, Modal, Platform, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Button, IconName, PressableScale, Title, haptic, useKeyboardHeight } from './ui';
import { colors, fonts, fontSize, radius, shadow, spacing } from '../lib/theme';

export function BigAction({
  icon,
  title,
  sub,
  onPress,
  primary,
  compact,
}: {
  icon: IconName;
  title: string;
  sub?: string;
  onPress: () => void;
  /** The most common task of the screen: solid blue. Use it once. */
  primary?: boolean;
  /** Half-width version, icon on top. */
  compact?: boolean;
}) {
  return (
    <PressableScale
      onPress={onPress}
      hapticKind="medium"
      accessibilityRole="button"
      accessibilityLabel={sub ? `${title}. ${sub}` : title}
      style={[styles.big, primary && styles.bigPrimary, compact && styles.bigCompact]}
    >
      <View style={[styles.bigIcon, primary && styles.bigIconPrimary]}>
        <Feather name={icon} size={26} color={primary ? colors.white : colors.primary} />
      </View>
      <View style={compact ? undefined : { flex: 1, minWidth: 0 }}>
        <Text style={[styles.bigTitle, primary && { color: colors.white }]}>{title}</Text>
        {sub ? <Text style={[styles.bigSub, primary && { color: 'rgba(255,255,255,0.88)' }]}>{sub}</Text> : null}
      </View>
      {compact ? null : <Feather name="chevron-right" size={22} color={primary ? colors.white : colors.gray400} />}
    </PressableScale>
  );
}

/** Height to leave at the end of a scroll view that has an ActionBar over it. */
export const ACTION_BAR_SPACE = 120;

// Lets what floats over the corner make room while a bar is on screen.
let bars = 0;
const barListeners = new Set<() => void>();
const countBar = (n: number) => { bars += n; barListeners.forEach((l) => l()); };
const onBars = (l: () => void) => { barListeners.add(l); return () => { barListeners.delete(l); }; };
export const useActionBarShown = () => useSyncExternalStore(onBars, () => bars > 0, () => false);

export function ActionBar({
  title,
  icon,
  onPress,
  loading,
  missing,
  disabled,
}: {
  title: string;
  icon?: IconName;
  onPress: () => void;
  loading?: boolean;
  /** What the person still has to fill in. While set, the button explains instead of failing. */
  missing?: string | null;
  disabled?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const kb = useKeyboardHeight();
  useEffect(() => { countBar(1); return () => countBar(-1); }, []);
  // While typing the keyboard owns the bottom of the screen; the bar comes back when it closes.
  if (kb > 0) return null;
  return (
    <View style={[styles.bar, { paddingBottom: Math.max(insets.bottom, 10) + 8 }]} nativeID="action-bar" pointerEvents="box-none">
      {missing ? <Text style={styles.missing} accessibilityLiveRegion="polite">{missing}</Text> : null}
      <Button title={title} icon={icon} onPress={onPress} loading={loading} disabled={disabled || !!missing} />
    </View>
  );
}

export type DoneInfo = {
  title: string;
  text?: string;
  /** Most likely next step, e.g. "Registrar otro paquete". */
  next?: { label: string; icon?: IconName; onPress: () => void };
  /** Leaves the flow. */
  close?: { label: string; onPress?: () => void };
  /** payment: booked, but something is still owed. */
  tone?: 'success' | 'offline' | 'payment';
};

export function Done({ info, onClose }: { info: DoneInfo | null; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const pop = useRef(new Animated.Value(0)).current;
  // Keep the last content while the modal slides away
  const last = useRef<DoneInfo | null>(info);
  if (info) last.current = info;
  const d = last.current;
  useEffect(() => {
    if (!info) return;
    haptic('success');
    AccessibilityInfo.announceForAccessibility?.(info.title);
    pop.setValue(0);
    Animated.spring(pop, { toValue: 1, friction: 6, tension: 90, useNativeDriver: Platform.OS !== 'web' }).start();
  }, [info, pop]);
  // Run the action once the modal is gone: iOS can't open the camera over it.
  const leave = (fn?: () => void) => {
    onClose();
    if (fn) setTimeout(fn, 450);
  };
  const off = d?.tone === 'offline', pay = d?.tone === 'payment';
  return (
    <Modal visible={!!info} animationType="fade" onRequestClose={() => leave(d?.close?.onPress)} statusBarTranslucent>
      {d ? (
        <View style={[styles.done, { paddingTop: insets.top + spacing.xl, paddingBottom: Math.max(insets.bottom, 16) + spacing.sm }]}>
          <View style={styles.doneMid}>
            <Animated.View style={[styles.doneIcon, off && { backgroundColor: colors.warning }, pay && { backgroundColor: colors.primary }, { transform: [{ scale: pop.interpolate({ inputRange: [0, 1], outputRange: [0.4, 1] }) }] }]}>
              <Feather name={off ? 'clock' : pay ? 'credit-card' : 'check'} size={56} color={colors.white} />
            </Animated.View>
            <Title size="xl" style={styles.doneTitle}>{d.title}</Title>
            {d.text ? <Text style={styles.doneText}>{d.text}</Text> : null}
          </View>
          <View style={{ gap: spacing.sm }}>
            {d.next ? <Button title={d.next.label} icon={d.next.icon} onPress={() => leave(d.next?.onPress)} /> : null}
            <Button title={d.close?.label ?? 'Listo'} variant={d.next ? 'ghost' : 'primary'} onPress={() => leave(d.close?.onPress)} />
          </View>
        </View>
      ) : null}
    </Modal>
  );
}

export function More({
  title,
  summary,
  children,
  open: forced,
}: {
  title: string;
  /** Current values, so there is no need to open it to check. */
  summary?: string;
  children: ReactNode;
  /** Opens it by itself, e.g. when something inside still needs an answer. */
  open?: boolean;
}) {
  const [open, setOpen] = useState(!!forced);
  useEffect(() => { if (forced) setOpen(true); }, [forced]);
  return (
    <View style={styles.more}>
      <PressableScale
        onPress={() => setOpen((v) => !v)}
        hapticKind="select"
        scaleTo={0.99}
        style={styles.moreHead}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={summary ? `${title}: ${summary}` : title}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.moreTitle}>{title}</Text>
          {summary && !open ? <Text style={styles.moreSum} numberOfLines={2}>{summary}</Text> : null}
        </View>
        <Feather name={open ? 'chevron-up' : 'chevron-down'} size={20} color={colors.primary} />
      </PressableScale>
      {open ? <View style={styles.moreBody}>{children}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  big: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    minHeight: 88,
    padding: 16,
    borderRadius: 24,
    backgroundColor: colors.surface,
    ...shadow.card,
  },
  bigPrimary: { backgroundColor: colors.primary, minHeight: 104 },
  bigCompact: { flexDirection: 'column', alignItems: 'flex-start', gap: 12, minHeight: 138 },
  bigIcon: { width: 54, height: 54, borderRadius: 18, backgroundColor: colors.primaryLight, alignItems: 'center', justifyContent: 'center' },
  bigIconPrimary: { backgroundColor: 'rgba(255,255,255,0.2)' },
  bigTitle: { fontFamily: fonts.displayBold, fontSize: 18, lineHeight: 23, color: colors.text, letterSpacing: -0.2 },
  bigSub: { fontSize: fontSize.sm + 1, lineHeight: 19, color: colors.textMuted, marginTop: 2 },

  bar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: spacing.md,
    paddingTop: 12,
    backgroundColor: 'rgba(244,246,250,0.96)',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.gray200,
  },
  missing: { fontSize: fontSize.sm + 1, fontWeight: '600', color: colors.warning, textAlign: 'center', marginBottom: 8 },

  done: { flex: 1, backgroundColor: colors.background, paddingHorizontal: spacing.lg },
  doneMid: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  doneIcon: { width: 116, height: 116, borderRadius: 58, backgroundColor: colors.success, alignItems: 'center', justifyContent: 'center', marginBottom: spacing.lg },
  doneTitle: { fontSize: 28, lineHeight: 34, textAlign: 'center' },
  doneText: { fontSize: 17, lineHeight: 25, color: colors.gray600, textAlign: 'center', marginTop: 10, maxWidth: 320 },

  more: { backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.gray100 },
  moreHead: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 60, paddingHorizontal: 16, paddingVertical: 12 },
  moreTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  moreSum: { fontSize: fontSize.sm + 1, color: colors.textMuted, marginTop: 2 },
  moreBody: { paddingHorizontal: 16, paddingBottom: 16, gap: spacing.md },
});
