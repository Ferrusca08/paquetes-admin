/**
 * The assistant's mark and the ways to reach it.
 *
 * AssistantStar: a single four-point star, the same in every place.
 * AssistantDock: wraps the tabs. On every tab but Inicio it floats a round
 *   liquid-glass button over the bottom right corner. On Inicio that button
 *   becomes a search-like bar (AssistantBarSlot) and goes back when leaving.
 * AssistantHeaderButton: the same door from detail screens, in their header.
 *
 * How the change works: the bar at rest is part of Inicio, so it scrolls with
 * it. Only while changing tabs a copy travels over the tabs between both
 * places. Both are the same height, so just the position and width change.
 */
import { ComponentRef, createContext, ReactNode, RefObject, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Platform, StyleSheet, Text, View } from 'react-native';
import { router, useSegments } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import { colors, fontSize, spacing } from '../lib/theme';
import { Glass } from './Glass';
import { BottomSpace, isReduceMotion, PressableScale, useKeyboardHeight } from './ui';

export const DOCK_SIZE = 56;
const EDGE = 16;
const STAR = 26;
const native = Platform.OS !== 'web';

/** Distance from the bottom: over the native tab bar (49 pt on iOS, 80 dp on Android). */
export function useDockBottom() {
  const insets = useSafeAreaInsets();
  return (Platform.OS === 'android' ? insets.bottom + 80 : Math.max(insets.bottom, 20) + 49) + 14;
}

export function AssistantStar({ size = STAR, thinking = false }: { size?: number; thinking?: boolean }) {
  const beat = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!thinking || isReduceMotion()) return;
    const to = (toValue: number) => Animated.timing(beat, { toValue, duration: 520, useNativeDriver: native });
    const run = Animated.loop(Animated.sequence([to(0.72), to(1)]));
    run.start();
    return () => {
      run.stop();
      beat.setValue(1);
    };
  }, [thinking, beat]);
  return (
    <Animated.View style={{ transform: [{ scale: beat }] }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <Svg width={size} height={size} viewBox="0 0 24 24">
        <Path d="M12 1.5c.9 6.6 3.9 9.6 10.5 10.5C15.9 12.9 12.9 15.9 12 22.5 11.1 15.9 8.1 12.9 1.5 12 8.1 11.1 11.1 8.1 12 1.5z" fill={colors.primary} />
      </Svg>
    </Animated.View>
  );
}

/** The star on a white disc, for the chat. */
export function AssistantMark({ size = 40, thinking = false }: { size?: number; thinking?: boolean }) {
  return (
    <View style={[styles.disc, { width: size, height: size, borderRadius: size / 2 }]}>
      <AssistantStar size={size * 0.52} thinking={thinking} />
    </View>
  );
}

type Href = '/(resident)/assistant' | '/(admin)/assistant';
type ViewRef = ComponentRef<typeof View>;
type Rect = { x: number; y: number; w: number };
type Dock = { label: string; atRest: boolean; slot: RefObject<ViewRef | null>; open: () => void; placed: () => void };
const DockContext = createContext<Dock | null>(null);

function BarText({ label }: { label: string }) {
  return <Text style={styles.label} numberOfLines={1} maxFontSizeMultiplier={1.3}>{label}</Text>;
}

/** Where the bar lives on Inicio. Always takes its space, so nothing moves when it arrives. */
export function AssistantBarSlot() {
  const dock = useContext(DockContext);
  if (!dock) return null;
  return (
    <View ref={dock.slot} collapsable={false} style={styles.slot} onLayout={dock.placed}>
      {dock.atRest ? (
        <PressableScale onPress={dock.open} scaleTo={0.98} accessibilityRole="button" accessibilityLabel={`${dock.label}. Abrir el asistente`}>
          <Glass radius={DOCK_SIZE / 2} style={styles.pill}>
            <AssistantStar />
            <BarText label={dock.label} />
          </Glass>
        </PressableScale>
      ) : null}
    </View>
  );
}

const measure = (ref: RefObject<ViewRef | null>) =>
  new Promise<Rect & { h: number }>((done) => {
    if (!ref.current) return done({ x: 0, y: 0, w: 0, h: 0 });
    ref.current.measureInWindow((x, y, w, h) => done({ x: x ?? 0, y: y ?? 0, w: w ?? 0, h: h ?? 0 }));
  });
const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

export function AssistantDock({ href, label, enabled, children }: { href: Href; label: string; enabled: boolean; children: ReactNode }) {
  const kb = useKeyboardHeight();
  const bottom = useDockBottom();

  // Screens opened over the tabs (the chat, a detail) don't change which tab is underneath.
  const segments = useSegments() as string[];
  const i = segments.indexOf('(tabs)');
  const lastHome = useRef(true);
  if (i >= 0) lastHome.current = !segments[i + 1] || segments[i + 1] === 'index';
  const onHome = lastHome.current;

  const [size, setSize] = useState({ w: 0, h: 0 });
  // bar: at rest inside Inicio. icon: at rest over the other tabs.
  const [phase, setPhase] = useState<'bar' | 'icon' | 'moving'>(onHome ? 'bar' : 'icon');
  // The travelling copy stays a moment under the resting bar, so the swap has no gap.
  const [copy, setCopy] = useState(!onHome);

  const root = useRef<ViewRef>(null);
  const slot = useRef<ViewRef>(null);
  const x = useRef(new Animated.Value(0)).current;
  const y = useRef(new Animated.Value(0)).current;
  const width = useRef(new Animated.Value(DOCK_SIZE)).current; // layout: not on the native driver
  const text = useRef(new Animated.Value(0)).current;
  const barRect = useRef<Rect | null>(null);
  const was = useRef(onHome);
  const moving = useRef(false);
  const turn = useRef(0);

  const corner = useMemo(() => ({ x: size.w - EDGE - DOCK_SIZE, y: size.h - bottom - DOCK_SIZE }), [size, bottom]);

  /** The bar's place on Inicio, relative to the dock; waits for the screen to be laid out. */
  const findBar = useCallback(async (tries: number) => {
    for (let n = 0; n < tries; n++) {
      const [r, s] = await Promise.all([measure(root), measure(slot)]);
      if (s.w > 0 && s.h > 0) return (barRect.current = { x: s.x - r.x, y: Math.max(s.y - r.y, -DOCK_SIZE * 2), w: s.w });
      await nextFrame();
    }
    return barRect.current;
  }, []);

  // At rest in the corner: follow rotations and inset changes without animating.
  useEffect(() => {
    if (moving.current || onHome || !size.w) return;
    x.setValue(corner.x);
    y.setValue(corner.y);
  }, [corner, onHome, size.w, x, y]);

  useEffect(() => {
    if (was.current === onHome) return;
    was.current = onHome;
    if (!enabled || !size.w) {
      setPhase(onHome ? 'bar' : 'icon');
      setCopy(!onHome);
      return;
    }
    const mine = ++turn.current;
    const interrupted = moving.current;
    moving.current = true;
    (async () => {
      const bar = await findBar(onHome ? 20 : 1);
      if (mine !== turn.current) return;
      if (!interrupted) {
        // Start exactly where the resting one is.
        const from = onHome || !bar ? { ...corner, w: DOCK_SIZE } : bar;
        x.setValue(from.x);
        y.setValue(from.y);
        width.setValue(from.w);
        text.setValue(onHome ? 0 : 1);
      }
      setCopy(true);
      setPhase('moving');
      const to = onHome && bar ? bar : { ...corner, w: DOCK_SIZE };
      const finish = () => {
        if (mine !== turn.current) return;
        moving.current = false;
        setPhase(onHome ? 'bar' : 'icon');
        if (onHome) setTimeout(() => { if (mine === turn.current) setCopy(false); }, 80);
      };
      if (isReduceMotion() || (onHome && !bar)) {
        x.setValue(to.x);
        y.setValue(to.y);
        width.setValue(to.w);
        text.setValue(onHome ? 1 : 0);
        finish();
        return;
      }
      const spring = (v: Animated.Value, toValue: number, useNativeDriver: boolean) =>
        Animated.spring(v, { toValue, stiffness: 210, damping: 25, mass: 1, restDisplacementThreshold: 0.5, restSpeedThreshold: 5, useNativeDriver });
      Animated.parallel([
        spring(x, to.x, native),
        spring(y, to.y, native),
        spring(width, to.w, false),
        Animated.timing(text, { toValue: onHome ? 1 : 0, duration: onHome ? 200 : 110, delay: onHome ? 170 : 0, useNativeDriver: native }),
      ]).start(({ finished }) => finished && finish());
    })();
  }, [onHome, enabled, size.w, corner, findBar, x, y, width, text]);

  const open = useCallback((focus: boolean) => router.push((focus ? `${href}?focus=1` : href) as never), [href]);
  const value = useMemo<Dock | null>(
    () => (enabled ? { label, atRest: phase === 'bar', slot, open: () => open(true), placed: () => { findBar(1); } } : null),
    [enabled, label, phase, open, findBar],
  );

  return (
    <DockContext.Provider value={value}>
      <BottomSpace.Provider value={enabled && !onHome ? DOCK_SIZE + 12 : 0}>
        <View
          ref={root}
          collapsable={false}
          style={{ flex: 1 }}
          onLayout={(e) => {
            const { width: w, height: h } = e.nativeEvent.layout;
            setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
          }}
        >
          {children}
          {enabled && copy && size.w > 0 && kb === 0 ? (
            <Animated.View style={[styles.dock, { transform: [{ translateX: x }, { translateY: y }] }]} pointerEvents={phase === 'icon' ? 'box-none' : 'none'}>
              <PressableScale onPress={() => open(false)} scaleTo={0.92} accessibilityRole="button" accessibilityLabel="Preguntar al asistente">
                <Animated.View style={{ width }}>
                  <Glass radius={DOCK_SIZE / 2} style={styles.pill}>
                    <AssistantStar />
                    {phase === 'moving' ? <Animated.View style={{ flex: 1, minWidth: 0, overflow: 'hidden', opacity: text }}><BarText label={label} /></Animated.View> : null}
                  </Glass>
                </Animated.View>
              </PressableScale>
            </Animated.View>
          ) : null}
        </View>
      </BottomSpace.Provider>
    </DockContext.Provider>
  );
}

export function AssistantHeaderButton({ href }: { href: Href }) {
  return (
    <PressableScale onPress={() => router.push(href)} scaleTo={0.92} style={styles.header} accessibilityRole="button" accessibilityLabel="Preguntar al asistente">
      <AssistantStar size={24} />
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  disc: { alignItems: 'center', justifyContent: 'center', backgroundColor: colors.white, borderWidth: 1, borderColor: colors.gray200 },
  slot: { height: DOCK_SIZE, marginTop: spacing.md },
  dock: { position: 'absolute', left: 0, top: 0, zIndex: 40, elevation: 9 },
  // The star keeps the same inset in both shapes, so it never jumps inside the pill.
  pill: { height: DOCK_SIZE, flexDirection: 'row', alignItems: 'center', gap: 12, paddingLeft: (DOCK_SIZE - STAR) / 2 },
  label: { flex: 1, fontSize: fontSize.md, color: colors.gray600, paddingRight: 16 },
  header: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
