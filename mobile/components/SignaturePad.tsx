/**
 * On-screen signature, drawn with a finger.
 *
 * Output is SVG path data ("M x y L x y …") in a fixed 600×240 coordinate
 * space, whatever the pad's size on screen. The backend validates it and
 * builds the SVG document itself, so only path data ever leaves the device.
 * Works in Expo Go (react-native-svg only, no native extras).
 */
import { useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, PanResponder, LayoutChangeEvent } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { Feather } from '@expo/vector-icons';
import { PressableScale } from './ui';
import { colors, spacing, fontSize, radius } from '../lib/theme';

const VB_W = 600;
const VB_H = 240;

export function SignaturePad({
  onChange,
  onDrawingChange,
}: {
  /** Path data, or '' when cleared. */
  onChange: (pathData: string) => void;
  /** true while the finger is down — use it to lock the parent ScrollView. */
  onDrawingChange?: (drawing: boolean) => void;
}) {
  const [width, setWidth] = useState(0);
  const [strokes, setStrokes] = useState<string[]>([]);
  const [current, setCurrent] = useState('');
  const currentRef = useRef('');
  const strokesRef = useRef<string[]>([]);
  const scale = width ? VB_W / width : 1;
  // The responder is memoized; read the latest callbacks through refs.
  const cb = useRef({ onChange, onDrawingChange });
  cb.current = { onChange, onDrawingChange };

  const pt = (x: number, y: number) =>
    `${Math.round(Math.max(0, Math.min(VB_W, x * scale)))} ${Math.round(Math.max(0, Math.min(VB_H, y * scale)))}`;

  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (e) => {
          cb.current.onDrawingChange?.(true);
          const { locationX, locationY } = e.nativeEvent;
          currentRef.current = `M ${pt(locationX, locationY)}`;
          setCurrent(currentRef.current);
        },
        onPanResponderMove: (e) => {
          const { locationX, locationY } = e.nativeEvent;
          currentRef.current += ` L ${pt(locationX, locationY)}`;
          setCurrent(currentRef.current);
        },
        onPanResponderRelease: () => finish(),
        onPanResponderTerminate: () => finish(),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scale],
  );

  function finish() {
    cb.current.onDrawingChange?.(false);
    let s = currentRef.current;
    if (!s) return;
    // A tap (no movement) still leaves a visible dot.
    if (!s.includes(' L ')) s += ` L ${s.slice(2)}`;
    strokesRef.current = [...strokesRef.current, s];
    currentRef.current = '';
    setCurrent('');
    setStrokes(strokesRef.current);
    cb.current.onChange(strokesRef.current.join(' '));
  }

  const clear = () => {
    strokesRef.current = [];
    setStrokes([]);
    onChange('');
  };

  const onLayout = (e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width);
  const height = width ? (width * VB_H) / VB_W : 0;
  const empty = strokes.length === 0 && !current;

  return (
    <View>
      <View
        style={[styles.pad, { height: height || 140 }]}
        onLayout={onLayout}
        {...responder.panHandlers}
        accessibilityLabel="Área de firma"
      >
        {width > 0 && (
          <Svg width={width} height={height} viewBox={`0 0 ${VB_W} ${VB_H}`}>
            {[...strokes, current].filter(Boolean).map((d, i) => (
              <Path key={i} d={d} stroke={colors.gray900} strokeWidth={4} fill="none" strokeLinecap="round" strokeLinejoin="round" />
            ))}
          </Svg>
        )}
        {empty && (
          <View style={styles.placeholder} pointerEvents="none">
            <Feather name="edit-3" size={20} color={colors.gray400} />
            <Text style={styles.placeholderText}>Firme aquí con el dedo</Text>
          </View>
        )}
        <View style={styles.baseline} pointerEvents="none" />
      </View>
      <PressableScale onPress={clear} disabled={empty} style={[styles.clear, empty && { opacity: 0.4 }]} accessibilityRole="button" accessibilityLabel="Borrar firma">
        <Feather name="rotate-ccw" size={14} color={colors.gray700} />
        <Text style={styles.clearText}>Borrar firma</Text>
      </PressableScale>
    </View>
  );
}

const styles = StyleSheet.create({
  pad: {
    backgroundColor: colors.white,
    borderWidth: 2,
    borderColor: colors.gray200,
    borderStyle: 'dashed',
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  placeholder: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', gap: 6 },
  placeholderText: { color: colors.gray400, fontSize: fontSize.sm },
  baseline: { position: 'absolute', left: '8%', right: '8%', bottom: '22%', height: 1, backgroundColor: colors.gray200 },
  clear: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-end',
    paddingVertical: 8,
    paddingHorizontal: spacing.sm,
    marginTop: 4,
    minHeight: 44,
  },
  clearText: { fontSize: fontSize.sm, color: colors.gray700, fontWeight: '600' },
});
