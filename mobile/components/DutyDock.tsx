/**
 * The guard on duty, always at hand: a round liquid-glass button with their
 * initials over the bottom right corner of every caseta tab. Tap to change
 * guard. Right after a change it opens for a moment to show the whole name.
 * Administrators using the caseta screens get the way back instead.
 */
import { ReactNode, useEffect, useRef, useState } from 'react';
import { Alert, Animated, Platform, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useAuth } from '../lib/hooks/useAuth';
import { clearOnDuty, requestOnDutyPicker, shortName, useOnDuty } from '../lib/onDuty';
import { DOCK_SIZE, useDockBottom } from './AssistantButton';
import { useActionBarShown } from './flow';
import { Glass } from './Glass';
import { isReduceMotion, PressableScale, useKeyboardHeight } from './ui';
import { colors, fonts } from '../lib/theme';

/** Room for the ActionBar when a screen shows one. */
const LIFT = 100;
const OPEN_WIDTH = 220;
const SHOW_NAME_MS = 2600;

export function confirmGuardSignOut(signOut: () => Promise<unknown> | void) {
  Alert.alert('Cerrar sesión', '¿Quieres salir de tu cuenta?', [
    { text: 'Cancelar', style: 'cancel' },
    { text: 'Salir', style: 'destructive', onPress: async () => { await clearOnDuty(); await signOut(); } },
  ]);
}

const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('');

export function DutyDock({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { onDuty, loaded } = useOnDuty();
  const kb = useKeyboardHeight();
  const bottom = useDockBottom();
  const raised = useActionBarShown();
  const admin = user?.role === 'ADMIN';
  const name = onDuty?.name;

  const lift = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(lift, { toValue: raised ? -LIFT : 0, duration: isReduceMotion() ? 0 : 220, useNativeDriver: Platform.OS !== 'web' }).start();
  }, [raised, lift]);

  // Say who took over; on opening the app the initials are enough.
  const width = useRef(new Animated.Value(DOCK_SIZE)).current;
  const [open, setOpen] = useState(false);
  const before = useRef<string | undefined | null>(null);
  useEffect(() => {
    if (!loaded) return;
    const first = before.current === null;
    const changed = before.current !== name;
    before.current = name;
    if (first || !changed || !name) return;
    const to = (toValue: number) =>
      isReduceMotion()
        ? Animated.timing(width, { toValue, duration: 0, useNativeDriver: false })
        : Animated.spring(width, { toValue, stiffness: 210, damping: 25, mass: 1, useNativeDriver: false });
    setOpen(true);
    to(OPEN_WIDTH).start();
    const t = setTimeout(() => to(DOCK_SIZE).start(({ finished }) => finished && setOpen(false)), SHOW_NAME_MS);
    return () => {
      clearTimeout(t);
      width.stopAnimation();
      width.setValue(DOCK_SIZE);
      setOpen(false);
    };
  }, [name, loaded, width]);

  return (
    <View style={{ flex: 1 }}>
      {children}
      {user && kb === 0 ? (
        <Animated.View style={[styles.dock, { bottom, transform: [{ translateY: lift }] }]} pointerEvents="box-none">
          <PressableScale
            onPress={() => (admin ? router.navigate('/(admin)/(tabs)') : requestOnDutyPicker())}
            scaleTo={0.92}
            accessibilityRole="button"
            accessibilityLabel={admin ? 'Volver a administración' : name ? `Guardia en turno: ${name}. Cambiar` : 'Elegir guardia en turno'}
          >
            <Animated.View style={{ width }}>
              <Glass radius={DOCK_SIZE / 2} style={styles.pill}>
                <View style={styles.face}>
                  {admin ? <Feather name="grid" size={24} color={colors.primary} /> : name ? <Text style={styles.initials} allowFontScaling={false}>{initials(name)}</Text> : <Feather name="user" size={24} color={colors.primary} />}
                </View>
                {open && name ? <Text style={styles.name} numberOfLines={1}>{shortName(name)}</Text> : null}
              </Glass>
            </Animated.View>
          </PressableScale>
        </Animated.View>
      ) : null}
    </View>
  );
}

/** The same button in the header of screens opened over the tabs. */
export function DutyHeaderButton() {
  const { user } = useAuth();
  const { onDuty } = useOnDuty();
  if (user?.role !== 'GUARD') return null;
  return (
    <PressableScale onPress={requestOnDutyPicker} scaleTo={0.92} style={styles.header} accessibilityRole="button" accessibilityLabel={onDuty ? `Guardia en turno: ${onDuty.name}. Cambiar` : 'Elegir guardia en turno'}>
      {onDuty ? <Text style={styles.initials} allowFontScaling={false}>{initials(onDuty.name)}</Text> : <Feather name="user" size={22} color={colors.primary} />}
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  dock: { position: 'absolute', right: 16, zIndex: 40, elevation: 9 },
  pill: { height: DOCK_SIZE, flexDirection: 'row', alignItems: 'center' },
  face: { width: DOCK_SIZE - 2, alignItems: 'center', justifyContent: 'center' },
  initials: { fontFamily: fonts.displayBold, fontSize: 18, color: colors.primary },
  name: { flex: 1, minWidth: 0, fontFamily: fonts.displayBold, fontSize: 16, color: colors.text, paddingRight: 16 },
  header: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
