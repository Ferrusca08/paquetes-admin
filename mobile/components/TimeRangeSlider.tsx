/**
 * Start and end time on one track, in steps of the hours the server offers.
 * Drag either end, drag the middle to move it all, or tap a free part to go
 * there. It never covers a taken step: the ends stop at its edge.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { haptic, PressableScale } from './ui';
import { colors, fonts, fontSize, radius, shadow, spacing } from '../lib/theme';

export type TimeCell = { startTime: string; endTime: string; available: number };
export type TimeRange = { startTime: string; endTime: string; available: number };

const THUMB = 32;
const min = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** "2 h 30 min" */
export function lengthLabel(from: string, to: string) {
  const m = min(to) - min(from), h = Math.floor(m / 60), r = m % 60;
  return [h ? `${h} h` : '', r ? `${r} min` : ''].filter(Boolean).join(' ');
}

export function TimeRangeSlider({ openTime, closeTime, cells, onChange, onDragging }: {
  openTime: string;
  closeTime: string;
  /** Steps still ahead, with their room; what is missing (already past) can't be picked. */
  cells: TimeCell[];
  onChange: (range: TimeRange | null) => void;
  /** So the sheet around it stops scrolling meanwhile. */
  onDragging?: (on: boolean) => void;
}) {
  // The whole day as steps; past ones count as taken.
  const grid = useMemo(() => {
    const step = cells.length ? Math.max(...cells.map((c) => min(c.endTime) - min(c.startTime))) : 30;
    const room = new Map(cells.map((c) => [c.startTime, c.available]));
    const out: { from: number; to: number; room: number }[] = [];
    for (let m = min(openTime); m < min(closeTime); m += step) out.push({ from: m, to: Math.min(m + step, min(closeTime)), room: room.get(hhmm(m)) ?? 0 });
    return out;
  }, [openTime, closeTime, cells]);
  const total = min(closeTime) - min(openTime);

  // Selection as steps [a, b)
  const firstFree = (): [number, number] | null => {
    const a = grid.findIndex((c) => c.room > 0);
    return a < 0 ? null : [a, grid[a + 1]?.room > 0 ? a + 2 : a + 1];
  };
  const [sel, setSel] = useState<[number, number] | null>(firstFree);
  const [width, setWidth] = useState(0);

  const report = (s: [number, number] | null) =>
    onChange(s ? { startTime: hhmm(grid[s[0]].from), endTime: hhmm(grid[s[1] - 1].to), available: Math.min(...grid.slice(s[0], s[1]).map((c) => c.room)) } : null);
  useEffect(() => {
    const s = firstFree();
    setSel(s);
    report(s);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grid]);

  // The gesture lives longer than a render: it reads the latest values from here.
  const now = useRef({ sel, width, grid, report, onDragging });
  now.current = { sel, width, grid, report, onDragging };
  const drag = useRef<{ part: 'a' | 'b' | 'all'; from: [number, number] } | null>(null);

  const apply = (next: [number, number]) => {
    const cur = now.current.sel;
    if (cur && cur[0] === next[0] && cur[1] === next[1]) return;
    haptic('select');
    now.current.sel = next;
    setSel(next);
    now.current.report(next);
  };
  /** Ends of the free stretch around a step. */
  const stretch = (i: number): [number, number] => {
    const g = now.current.grid;
    let lo = i, hi = i + 1;
    while (lo > 0 && g[lo - 1].room > 0) lo--;
    while (hi < g.length && g[hi].room > 0) hi++;
    return [lo, hi];
  };
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  const nudge = (part: 'a' | 'b', by: number) => {
    const s = now.current.sel;
    if (!s) return;
    const [lo, hi] = stretch(s[0]);
    apply(part === 'a' ? [clamp(s[0] + by, lo, s[1] - 1), s[1]] : [s[0], clamp(s[1] + by, s[0] + 1, hi)]);
  };

  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => !!now.current.sel,
      onMoveShouldSetPanResponder: () => !!now.current.sel,
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      onPanResponderGrant: (e) => {
        const { sel: s, width: w, grid: g } = now.current;
        if (!s || !w) return;
        now.current.onDragging?.(true);
        const at = e.nativeEvent.locationX - THUMB / 2;
        const unit = w / g.length;
        const near = (i: number) => Math.abs(at - i * unit);
        // The closest end wins; far from both, but inside: everything moves.
        const part = Math.min(near(s[0]), near(s[1])) <= 28 ? (near(s[0]) < near(s[1]) ? 'a' : 'b') : at > s[0] * unit && at < s[1] * unit ? 'all' : null;
        if (part) {
          drag.current = { part, from: s };
          return;
        }
        const i = clamp(Math.floor(at / unit), 0, g.length - 1);
        if (g[i].room < 1) return;
        const [lo, hi] = stretch(i);
        const len = Math.min(s[1] - s[0], hi - lo);
        const a = clamp(i, lo, hi - len);
        apply([a, a + len]);
        drag.current = { part: 'all', from: [a, a + len] };
      },
      onPanResponderMove: (_, g) => {
        const d = drag.current, { width: w, grid: cellsNow } = now.current;
        if (!d || !w) return;
        const by = Math.round(g.dx / (w / cellsNow.length));
        const [a, b] = d.from;
        const [lo, hi] = stretch(a);
        if (d.part === 'a') apply([clamp(a + by, lo, b - 1), b]);
        else if (d.part === 'b') apply([a, clamp(b + by, a + 1, hi)]);
        else {
          const start = clamp(a + by, lo, hi - (b - a));
          apply([start, start + b - a]);
        }
      },
      onPanResponderRelease: () => { drag.current = null; now.current.onDragging?.(false); },
      onPanResponderTerminate: () => { drag.current = null; now.current.onDragging?.(false); },
    }),
  ).current;

  if (!sel) return <Text style={styles.none}>Ese día ya no hay lugar. Prueba con otro.</Text>;
  const from = hhmm(grid[sel[0]].from), to = hhmm(grid[sel[1] - 1].to);
  const x = (m: number) => ((m - min(openTime)) / total) * width;
  const left = x(grid[sel[0]].from), right = x(grid[sel[1] - 1].to);
  // Taken steps in a row are one mark
  const taken = grid.reduce<[number, number][]>((out, c) => {
    if (c.room > 0) return out;
    const last = out.at(-1);
    if (last && last[1] === c.from) last[1] = c.to;
    else out.push([c.from, c.to]);
    return out;
  }, []);
  const hours = [0, 0.25, 0.5, 0.75, 1].map((f) => hhmm(min(openTime) + Math.round((total * f) / 60) * 60)).filter((h, i, all) => all.indexOf(h) === i && min(h) <= min(closeTime));

  return (
    <View>
      <View style={styles.values}>
        <End label="Desde" value={from} onLess={() => nudge('a', -1)} onMore={() => nudge('a', 1)} />
        <End label="Hasta" value={to} onLess={() => nudge('b', -1)} onMore={() => nudge('b', 1)} />
      </View>
      <View style={styles.area} {...pan.panHandlers} accessible={false} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
        {/* The touch position is read from this view, so nothing inside takes touches */}
        <View style={styles.track} pointerEvents="none" onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          {taken.map(([a, b]) => <View key={a} style={[styles.taken, { left: x(a), width: x(b) - x(a) }]} />)}
          <View style={[styles.fill, { left, width: right - left }]} />
          <View style={[styles.thumb, { left: left - THUMB / 2 }]}><View style={styles.grip} /></View>
          <View style={[styles.thumb, { left: right - THUMB / 2 }]}><View style={styles.grip} /></View>
        </View>
        <View style={styles.hours} pointerEvents="none">
          {hours.map((h) => <Text key={h} style={[styles.hour, { left: x(min(h)) + THUMB / 2 - 25 }]}>{h}</Text>)}
        </View>
      </View>
      {taken.length ? (
        <View style={styles.legend}><View style={styles.legendMark} /><Text style={styles.legendText}>No disponible</Text></View>
      ) : null}
    </View>
  );
}

function End({ label, value, onLess, onMore }: { label: string; value: string; onLess: () => void; onMore: () => void }) {
  return (
    <View style={styles.end}>
      <PressableScale onPress={onLess} hapticKind={null} style={styles.step} accessibilityRole="button" accessibilityLabel={`${label} ${value}. Media hora antes`}>
        <Feather name="minus" size={18} color={colors.primary} />
      </PressableScale>
      <View style={{ alignItems: 'center' }}>
        <Text style={styles.endLabel}>{label}</Text>
        <Text style={styles.endValue} accessibilityLiveRegion="polite">{value}</Text>
      </View>
      <PressableScale onPress={onMore} hapticKind={null} style={styles.step} accessibilityRole="button" accessibilityLabel={`${label} ${value}. Media hora después`}>
        <Feather name="plus" size={18} color={colors.primary} />
      </PressableScale>
    </View>
  );
}

const styles = StyleSheet.create({
  none: { fontSize: fontSize.base, color: colors.gray500, marginVertical: spacing.md },
  values: { flexDirection: 'row', gap: spacing.sm },
  end: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1, borderColor: colors.gray200, borderRadius: radius.md, padding: 4 },
  endLabel: { fontSize: fontSize.xs, fontWeight: '600', color: colors.textMuted },
  endValue: { fontFamily: fonts.displayBold, fontSize: 20, color: colors.text, fontVariant: ['tabular-nums'] },
  step: { width: 44, height: 44, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primaryLight },
  area: { paddingHorizontal: THUMB / 2, paddingTop: 24, paddingBottom: 4 },
  track: { height: 12, borderRadius: 6, backgroundColor: colors.primaryLight },
  taken: { position: 'absolute', top: 0, bottom: 0, backgroundColor: colors.gray300 },
  fill: { position: 'absolute', top: 0, bottom: 0, backgroundColor: colors.primary },
  thumb: { position: 'absolute', top: (12 - THUMB) / 2, width: THUMB, height: THUMB, borderRadius: THUMB / 2, backgroundColor: colors.white, borderWidth: 2, borderColor: colors.primary, alignItems: 'center', justifyContent: 'center', ...shadow.raised },
  grip: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.primary },
  hours: { height: 20, marginTop: 16, marginHorizontal: -THUMB / 2 },
  hour: { position: 'absolute', width: 50, textAlign: 'center', fontSize: fontSize.xs, color: colors.textMuted },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 },
  legendMark: { width: 16, height: 8, borderRadius: 4, backgroundColor: colors.gray300 },
  legendText: { fontSize: fontSize.sm, color: colors.textMuted },
});
