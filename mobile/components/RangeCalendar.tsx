/**
 * Month calendar to pick one day or a range. First tap = first day (a single
 * day is already a valid answer), a later tap = last day. `single` picks one day.
 */
import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { haptic } from './ui';
import { colors, fonts, fontSize, radius } from '../lib/theme';

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const WEEK = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];
const DAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

const pad = (n: number) => String(n).padStart(2, '0');
/** Local calendar date as YYYY-MM-DD. */
export const toYmd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** Noon, so a clock change never moves the day. */
const parse = (s: string) => new Date(`${s}T12:00:00`);
export function plusDays(s: string, n: number) {
  const d = parse(s);
  d.setDate(d.getDate() + n);
  return toYmd(d);
}
/** Days covered by the range, both ends included. */
/** "mié 30 dic", or "hoy, 30 dic". */
export const dayLabel = (s: string) => `${s === toYmd(new Date()) ? 'hoy,' : DAYS[parse(s).getDay()].slice(0, 3)} ${short(s)}`;
export const rangeDays = (from: string, to: string) => Math.round((parse(to).getTime() - parse(from).getTime()) / 864e5) + 1;

const short = (s: string) => `${Number(s.slice(8))} ${MONTHS[Number(s.slice(5, 7)) - 1].slice(0, 3)}`;
const long = (s: string) => `${DAYS[parse(s).getDay()]} ${Number(s.slice(8))} de ${MONTHS[Number(s.slice(5, 7)) - 1]}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** How far ahead a pass may start. */
const MONTHS_AHEAD = 12;

export function RangeCalendar({
  from,
  to,
  onChange,
  maxDays = 1,
  keepLength,
  hint = '',
  single,
  isOpen,
  lastDay,
  firstDay,
  plain,
  startAt,
}: {
  from: string;
  to: string;
  onChange: (from: string, to: string) => void;
  maxDays?: number;
  /** Moving the first day keeps the length (long passes) instead of starting over with one day. */
  keepLength?: boolean;
  /** Shown while the last day can still be picked. */
  hint?: string;
  single?: boolean;
  /** Days that can't be picked (closed, for instance) come back false. */
  isOpen?: (day: string) => boolean;
  /** Last day that can be picked; the arrows stop at its month. */
  lastDay?: string;
  /** First day that can be picked (today by default). */
  firstDay?: string;
  /** Without the text underneath: the screen already says the dates. */
  plain?: boolean;
  /** Day whose month opens first. */
  startAt?: string;
}) {
  const today = toYmd(new Date());
  const first = firstDay && firstDay > today ? firstDay : today;
  const [month, setMonth] = useState((startAt ?? from).slice(0, 7));
  const [pickingEnd, setPickingEnd] = useState(false);
  const [tooLong, setTooLong] = useState(false);

  const [y, m] = month.split('-').map(Number);
  const weeks = useMemo(() => {
    const blank = (new Date(y, m - 1, 1).getDay() + 6) % 7; // Monday first
    const total = new Date(y, m, 0).getDate();
    const cells: (string | null)[] = [...Array(blank).fill(null), ...Array.from({ length: total }, (_, i) => `${month}-${pad(i + 1)}`)];
    while (cells.length % 7) cells.push(null);
    return Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
  }, [month, y, m]);

  const move = (n: number) => {
    haptic('select');
    setMonth(toYmd(new Date(y, m - 1 + n, 1)).slice(0, 7));
  };
  const last = lastDay ? lastDay.slice(0, 7) : toYmd(new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 + MONTHS_AHEAD, 1)).slice(0, 7);

  const pick = (d: string) => {
    haptic('select');
    if (single) {
      onChange(d, d);
      return;
    }
    const over = pickingEnd && d > from && rangeDays(from, d) > maxDays;
    setTooLong(over);
    if (pickingEnd && d >= from && !over) {
      onChange(from, d);
      setPickingEnd(false);
      return;
    }
    onChange(d, keepLength ? plusDays(d, rangeDays(from, to) - 1) : d);
    setPickingEnd(true);
  };

  const n = rangeDays(from, to);
  return (
    <View>
      <View style={styles.box}>
        <View style={styles.head}>
          <Pressable onPress={() => move(-1)} disabled={month <= first.slice(0, 7)} style={[styles.arrow, month <= first.slice(0, 7) && styles.off]} accessibilityRole="button" accessibilityLabel="Mes anterior">
            <Feather name="chevron-left" size={22} color={colors.primary} />
          </Pressable>
          <Text style={styles.month} accessibilityLiveRegion="polite">{cap(MONTHS[m - 1])} {y}</Text>
          <Pressable onPress={() => move(1)} disabled={month >= last} style={[styles.arrow, month >= last && styles.off]} accessibilityRole="button" accessibilityLabel="Mes siguiente">
            <Feather name="chevron-right" size={22} color={colors.primary} />
          </Pressable>
        </View>
        <View style={styles.week} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {WEEK.map((w, i) => <Text key={i} style={styles.weekday}>{w}</Text>)}
        </View>
        {weeks.map((week, i) => (
          <View key={i} style={styles.week}>
            {week.map((d, j) => {
              if (!d) return <View key={j} style={styles.cell} />;
              const past = d < first || (!!lastDay && d > lastDay) || (!!isOpen && !isOpen(d));
              const edge = d === from || d === to;
              const inside = d >= from && d <= to;
              return (
                <Pressable
                  key={d}
                  onPress={() => pick(d)}
                  disabled={past}
                  style={styles.cell}
                  accessibilityRole="button"
                  accessibilityState={{ selected: inside, disabled: past }}
                  accessibilityLabel={`${long(d)}${d === today ? ', hoy' : ''}`}
                >
                  {inside && from !== to ? (
                    <View style={[styles.band, d === from && { left: '50%' }, d === to && { right: '50%' }]} />
                  ) : null}
                  <View style={[styles.dot, d === today && styles.today, edge && styles.edge]}>
                    <Text style={[styles.num, past && styles.past, inside && styles.numIn, edge && styles.numEdge]}>{Number(d.slice(8))}</Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
      {plain ? null : <Text style={styles.summary} accessibilityLiveRegion="polite">
        {single ? cap(long(from)) : n === 1 ? `${cap(long(from))}, solo ese día` : `Del ${short(from)} al ${short(to)} (${n} días)`}
      </Text>}
      {tooLong ? (
        <Text style={[styles.hint, { color: colors.warning }]}>El pase dura máximo {maxDays} días. Toca de nuevo el último día.</Text>
      ) : pickingEnd ? (
        <Text style={styles.hint}>{hint}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: 1, borderColor: colors.gray200, borderRadius: radius.lg, padding: 8, backgroundColor: colors.white },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  arrow: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  off: { opacity: 0.25 },
  month: { fontFamily: fonts.displayBold, fontSize: 17, color: colors.text },
  week: { flexDirection: 'row' },
  weekday: { flex: 1, textAlign: 'center', fontSize: fontSize.xs, fontWeight: '700', color: colors.textMuted, paddingVertical: 4 },
  cell: { flex: 1, height: 44, alignItems: 'center', justifyContent: 'center' },
  band: { position: 'absolute', top: 3, bottom: 3, left: 0, right: 0, backgroundColor: colors.primaryLight },
  dot: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  today: { borderWidth: 1.5, borderColor: colors.primary },
  edge: { backgroundColor: colors.primary },
  num: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray800 },
  past: { color: colors.gray300 },
  numIn: { color: colors.primaryDark },
  numEdge: { color: colors.white, fontWeight: '700' },
  summary: { fontSize: fontSize.base, fontWeight: '700', color: colors.text, marginTop: 10 },
  hint: { fontSize: fontSize.sm + 1, color: colors.textMuted, marginTop: 2, lineHeight: 19 },
});
