/**
 * "¿Quién está de turno?" — picker for a caseta phone shared by several guards
 * under one account. Opens by itself when nobody is picked (or the pick is older
 * than a shift), and on demand from the home pill. The roster comes from the
 * building's guard shifts; whoever is scheduled right now is suggested first.
 */
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getOnDuty, listGuardNames } from '../lib/graphql/operations';
import { useAuth } from '../lib/hooks/useAuth';
import { confirmGuardSignOut } from './DutyDock';
import { dismissOnDutyPicker, onDutyStale, setOnDuty, useOnDuty } from '../lib/onDuty';
import { colors, fonts, fontSize, radius, spacing } from '../lib/theme';
import { Button, Field, KeyboardAwareScrollView, PressableScale, haptic, useSheetKeyboard } from './ui';

const client = generateClient();
type Shift = { personName: string; startTime: string; endTime: string };
const rosterKey = (b: string) => `pt_guardRoster_${b}`;

export function OnDutyPicker({ buildingId }: { buildingId?: string }) {
  const { signOut } = useAuth();
  const { onDuty, loaded, pickerRequested } = useOnDuty();
  const stale = loaded && onDutyStale(onDuty, buildingId);
  const visible = !!buildingId && (stale || pickerRequested);
  const sheetKb = useSheetKeyboard();

  const [roster, setRoster] = useState<string[] | null>(null);
  const [now, setNow] = useState<Shift[]>([]);
  const [other, setOther] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!visible || !buildingId) return;
    let alive = true;
    (async () => {
      // Cached roster first (works offline), then refresh from the API.
      const cached = await AsyncStorage.getItem(rosterKey(buildingId));
      if (cached && alive) setRoster(JSON.parse(cached));
      try {
        const [r, d] = (await Promise.all([
          client.graphql({ query: listGuardNames, variables: { buildingId } }),
          client.graphql({ query: getOnDuty, variables: { buildingId } }),
        ])) as [{ data: { listGuardNames: string[] } }, { data: { getOnDuty: (Shift & { role: string })[] } }];
        if (!alive) return;
        setRoster(r.data.listGuardNames);
        setNow(d.data.getOnDuty.filter((s) => s.role === 'GUARD'));
        AsyncStorage.setItem(rosterKey(buildingId), JSON.stringify(r.data.listGuardNames));
      } catch {
        if (alive && !cached) setRoster([]);
      }
    })();
    return () => {
      alive = false;
    };
  }, [visible, buildingId]);

  // Scheduled-now first, then the rest alphabetically.
  const people = useMemo(() => {
    const sched = new Map(now.map((s) => [s.personName, s]));
    return [...(roster ?? [])].sort((a, b) => Number(sched.has(b)) - Number(sched.has(a)) || a.localeCompare(b, 'es'))
      .map((name) => ({ name, shift: sched.get(name) }));
  }, [roster, now]);

  const pick = async (name: string) => {
    if (!name.trim()) return;
    setSaving(true);
    haptic('success');
    await setOnDuty(name, buildingId);
    setOther('');
    setSaving(false);
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={() => { if (!stale) dismissOnDutyPicker(); }}>
      <View style={styles.backdrop}>
        <View style={[styles.sheet, sheetKb.sheetStyle]}>
          <KeyboardAwareScrollView keyboardPadding={false} keyboardShouldPersistTaps="handled" style={{ maxHeight: sheetKb.maxHeight(620) }}>
            <View style={styles.iconWrap}>
              <Feather name="shield" size={26} color={colors.primary} />
            </View>
            <Text style={styles.title}>¿Quién está de turno?</Text>
            <Text style={styles.intro}>
              Este teléfono lo comparten varios guardias. Todo lo que registres quedará a tu nombre.
            </Text>

            {roster === null ? (
              <ActivityIndicator style={{ marginVertical: spacing.lg }} color={colors.primary} />
            ) : (
              <View style={styles.list}>
                {people.map(({ name, shift }) => {
                  const current = onDuty?.name === name && !stale;
                  return (
                    <PressableScale
                      key={name}
                      style={[styles.person, shift && styles.personNow, current && styles.personCurrent]}
                      onPress={() => pick(name)}
                      disabled={saving}
                      accessibilityRole="button"
                      accessibilityLabel={`${name}${shift ? `, turno de ${shift.startTime} a ${shift.endTime}` : ''}`}
                    >
                      <View style={[styles.avatar, shift && styles.avatarNow]}>
                        <Text style={[styles.avatarText, shift && styles.avatarTextNow]}>
                          {name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('')}
                        </Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.personName}>{name}</Text>
                        {shift ? (
                          <Text style={styles.personSub}>De turno ahora · {shift.startTime}–{shift.endTime}</Text>
                        ) : current ? (
                          <Text style={styles.personSub}>Seleccionado</Text>
                        ) : null}
                      </View>
                      <Feather name={current ? 'check-circle' : 'chevron-right'} size={20} color={current ? colors.success : colors.gray400} />
                    </PressableScale>
                  );
                })}
              </View>
            )}

            <Field
              label={people.length ? '¿No estás en la lista?' : 'Tu nombre'}
              icon="user"
              value={other}
              onChangeText={setOther}
              placeholder="Nombre y apellido"
              autoCapitalize="words"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={() => pick(other)}
              style={{ marginTop: spacing.md }}
            />
            {other.trim().length > 2 && (
              <Button title={`Entrar como ${other.trim()}`} icon="log-in" onPress={() => pick(other)} loading={saving} style={{ marginTop: spacing.sm }} />
            )}
            <Button title="Cerrar sesión" icon="log-out" variant="ghost" onPress={() => confirmGuardSignOut(signOut)} style={{ marginTop: spacing.sm }} />
            {!stale && (
              <Button title="Cancelar" variant="ghost" onPress={dismissOnDutyPicker} style={{ marginTop: spacing.sm }} />
            )}
          </KeyboardAwareScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.6)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: colors.white, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: spacing.lg, paddingBottom: spacing.xl },
  iconWrap: {
    alignSelf: 'center', width: 52, height: 52, borderRadius: 26, backgroundColor: colors.primaryLight,
    alignItems: 'center', justifyContent: 'center', marginBottom: spacing.sm,
  },
  title: { fontFamily: fonts.displayBold, fontSize: fontSize.xl, color: colors.text, textAlign: 'center' },
  intro: { fontSize: fontSize.sm, color: colors.gray500, textAlign: 'center', marginTop: 4, marginBottom: spacing.md, lineHeight: 20 },
  list: { gap: 8 },
  person: {
    flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 60, paddingHorizontal: 12, paddingVertical: 10,
    borderRadius: radius.lg, borderWidth: 1, borderColor: colors.gray200, backgroundColor: colors.white,
  },
  personNow: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
  personCurrent: { borderColor: colors.success },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.gray100, alignItems: 'center', justifyContent: 'center' },
  avatarNow: { backgroundColor: colors.primary },
  avatarText: { fontWeight: '700', color: colors.gray700 },
  avatarTextNow: { color: colors.white },
  personName: { fontSize: fontSize.base, fontWeight: '600', color: colors.text },
  personSub: { fontSize: fontSize.xs, color: colors.primaryDark, marginTop: 2 },
});
