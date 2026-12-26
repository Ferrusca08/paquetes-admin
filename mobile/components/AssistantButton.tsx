/**
 * The assistant's face and the ways to reach it.
 *
 * AssistantMark: a speech bubble with a roof light and two windows for eyes.
 *   The same mark on the button, the headers and the chat, so it is recognised.
 * AssistantDock: wraps the tabs and floats the button over the bottom right
 *   corner, on every tab. It says "Pregúntame" only until the person has opened
 *   it once (three times at most); after that it is just the small button.
 * AssistantHeaderButton: the same door from detail screens, in their header.
 */
import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Animated, LayoutAnimation, Platform, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path, Rect } from 'react-native-svg';
import { colors, fonts, motion, shadow } from '../lib/theme';
import { BottomSpace, isReduceMotion, PressableScale, useKeyboardHeight } from './ui';

const SIZE = 54;
const native = Platform.OS !== 'web';

/** blink: once each time the value changes. thinking: keeps blinking slowly. */
export function AssistantMark({ size = 40, blink = 0, thinking = false }: { size?: number; blink?: number; thinking?: boolean }) {
  const lid = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (isReduceMotion() || (!blink && !thinking)) return;
    const close = () => Animated.timing(lid, { toValue: 0.1, duration: 80, useNativeDriver: native });
    const open = () => Animated.timing(lid, { toValue: 1, duration: 130, useNativeDriver: native });
    const run = thinking
      ? Animated.loop(Animated.sequence([Animated.delay(650), close(), open()]))
      : Animated.sequence([Animated.delay(900), close(), open(), Animated.delay(110), close(), open()]);
    run.start();
    return () => {
      run.stop();
      lid.setValue(1);
    };
  }, [blink, thinking, lid]);

  const u = size / 48;
  const eye = { position: 'absolute' as const, top: 19 * u, width: 5 * u, height: 9 * u, borderRadius: 1.8 * u, backgroundColor: colors.primary, transform: [{ scaleY: lid }] };
  return (
    <View
      style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.ink }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Svg width={size} height={size} viewBox="0 0 48 48">
        <Rect x="22.6" y="8.5" width="2.8" height="6" rx="1.4" fill={colors.accent} />
        <Path d="M18 13h12a6 6 0 0 1 6 6v9a6 6 0 0 1-6 6h-7.5l-5.6 4.6c-.7.5-1.6.1-1.6-.8V33.4A6 6 0 0 1 12 28v-9a6 6 0 0 1 6-6z" fill={colors.white} />
      </Svg>
      <Animated.View style={[eye, { left: 17 * u }]} />
      <Animated.View style={[eye, { left: 26 * u }]} />
    </View>
  );
}

type Href = '/(resident)/assistant' | '/(admin)/assistant';
const HINT_KEY = 'assistant.hint'; // times the word was shown; 'done' once opened
const HINT_MAX = 3;

export function AssistantDock({ href, enabled, children }: { href: Href; enabled: boolean; children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const kb = useKeyboardHeight();
  const [blink, setBlink] = useState(0);
  const [hint, setHint] = useState(false);
  const show = useRef(new Animated.Value(0)).current;

  // It greets with a blink when the tabs open and when coming back to them; never on a timer.
  useFocusEffect(useCallback(() => setBlink((n) => n + 1), []));

  useEffect(() => {
    if (!enabled) return;
    let hide: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    Animated.timing(show, { toValue: 1, duration: isReduceMotion() ? 0 : motion.enter, delay: 400, useNativeDriver: native }).start();
    AsyncStorage.getItem(HINT_KEY)
      .then((v) => {
        const seen = Number(v ?? 0);
        if (gone || v === 'done' || seen >= HINT_MAX) return;
        setHint(true);
        AsyncStorage.setItem(HINT_KEY, String(seen + 1)).catch(() => {});
        hide = setTimeout(() => {
          if (native && !isReduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(motion.exit, 'easeInEaseOut', 'opacity'));
          setHint(false);
        }, 5000);
      })
      .catch(() => {});
    return () => {
      gone = true;
      if (hide) clearTimeout(hide);
    };
  }, [enabled, show]);

  const open = () => {
    setHint(false);
    AsyncStorage.setItem(HINT_KEY, 'done').catch(() => {});
    router.push(href);
  };

  // Above the native tab bar: 49 pt on iOS, 80 dp on Android, plus the system inset.
  const bottom = (Platform.OS === 'android' ? insets.bottom + 80 : Math.max(insets.bottom, 20) + 49) + 14;
  return (
    <BottomSpace.Provider value={enabled ? SIZE + 12 : 0}>
      <View style={{ flex: 1 }}>
        {children}
        {enabled && kb === 0 ? (
          <Animated.View style={[styles.dock, { bottom, opacity: show }]} pointerEvents="box-none">
            <PressableScale
              onPress={open}
              scaleTo={0.92}
              style={[styles.pill, hint && styles.pillOpen]}
              accessibilityRole="button"
              accessibilityLabel="Preguntar al asistente"
            >
              {hint ? <Text style={styles.hint} maxFontSizeMultiplier={1.3}>Pregúntame</Text> : null}
              <AssistantMark size={SIZE} blink={blink} />
            </PressableScale>
          </Animated.View>
        ) : null}
      </View>
    </BottomSpace.Provider>
  );
}

export function AssistantHeaderButton({ href }: { href: Href }) {
  return (
    <PressableScale onPress={() => router.push(href)} scaleTo={0.92} style={styles.header} accessibilityRole="button" accessibilityLabel="Preguntar al asistente">
      <AssistantMark size={34} />
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  dock: { position: 'absolute', right: 16, zIndex: 40, elevation: 9 },
  // The white ring keeps it apart from whatever scrolls underneath
  pill: { flexDirection: 'row', alignItems: 'center', borderRadius: 32, backgroundColor: colors.white, padding: 3, ...shadow.raised },
  pillOpen: { paddingLeft: 18, gap: 12 },
  hint: { fontFamily: fonts.displayBold, fontSize: 16, color: colors.ink },
  header: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
