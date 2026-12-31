/**
 * Caseta — "Me piden una clave".
 *
 * The carrier won't hand the package over without the resident's key. The
 * guard says who it is for; the key is either there already or the resident is
 * asked for it now. It ends in the package form with everything known filled in.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Linking, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { closeDeliveryKey, getDeliveryKey, requestDeliveryKey } from '../../lib/graphql/operations';
import type { DeliveryKey } from '../../lib/hooks/useDeliveryKeys';
import { useAuth } from '../../lib/hooks/useAuth';
import { COMMON_CARRIERS } from '../../lib/carriers';
import { cacheGet, cacheSet, isOnline, useOffline } from '../../lib/offline';
import { fetchAllResidents, unitKeyboard } from '../../lib/residents';
import { ActionBar, ACTION_BAR_SPACE } from '../../components/flow';
import { SelectField } from '../../components/SelectField';
import { Button, Chip, IconName, KeyboardAwareScrollView, haptic } from '../../components/ui';
import { colors, fonts, fontSize, radius, spacing } from '../../lib/theme';

type Resident = { id: string; fullName: string; towerName?: string; unitNumber?: string; unitId: string; phone?: string | null };

const client = generateClient();
const POLL_MS = 4000;
const PATIENCE_MS = 2 * 60_000;
const norm = (s?: string | null) => (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toUpperCase();
const errMsg = (e: any) => e?.errors?.[0]?.message?.replace(/^.*?:\s*(?=[A-ZÁÉÍÓÚ¿])/, '') || 'Revisa la conexión e intenta de nuevo.';
const firstName = (n?: string | null) => (n ?? '').split(' ')[0];

export default function GuardDeliveryKeyScreen() {
  const { user } = useAuth();
  const { online } = useOffline();
  const insets = useSafeAreaInsets();
  const buildingId = user?.buildingId ?? '';

  const [residents, setResidents] = useState<Resident[]>([]);
  const [carrier, setCarrier] = useState('Amazon');
  const [tower, setTower] = useState('');
  const [unit, setUnit] = useState('');
  const [asking, setAsking] = useState(false);
  const [found, setFound] = useState<DeliveryKey[] | null>(null);
  const [pick, setPick] = useState(0);
  const [since, setSince] = useState(0);
  const [now, setNow] = useState(Date.now());

  const current = found?.[Math.min(pick, found.length - 1)] ?? null;
  const live = useRef<DeliveryKey | null>(null);
  live.current = current;

  useEffect(() => {
    if (!buildingId) return;
    const cacheKey = `residents_${buildingId}`;
    (async () => {
      const cached = (await cacheGet<Resident[]>(cacheKey))?.data;
      if (cached?.length) setResidents(cached);
      if (!isOnline()) return;
      try {
        const all = await fetchAllResidents<Resident>(buildingId);
        setResidents(all);
        cacheSet(cacheKey, all);
      } catch {
        // keep the copy on the phone
      }
    })();
  }, [buildingId]);

  const towers = useMemo(
    () => [...new Set(residents.map((r) => r.towerName).filter((t): t is string => !!t))].sort((a, b) => a.localeCompare(b)),
    [residents],
  );
  const neighbors = useMemo(
    () => (tower && unit.trim() ? residents.filter((r) => norm(r.towerName) === norm(tower) && norm(r.unitNumber) === norm(unit)) : []),
    [residents, tower, unit],
  );
  const phone = neighbors.find((r) => r.phone)?.phone;
  const where = [tower, unit && `Depto ${unit}`].filter(Boolean).join(' · ');

  const ask = async (askNew = false) => {
    if (!neighbors.length) return;
    setAsking(true);
    try {
      const r = (await client.graphql({
        query: requestDeliveryKey,
        variables: { buildingId, unitId: neighbors[0].unitId, carrier, askNew },
      })) as { data: { requestDeliveryKey: DeliveryKey[] } };
      const list = r.data.requestDeliveryKey;
      haptic(list[0]?.status === 'READY' ? 'success' : 'light');
      setPick(0);
      setFound(list);
      setSince(Date.now());
      setNow(Date.now());
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo pedir la clave', `${errMsg(e)}\n\nPuedes llamar por interfón.`);
    } finally {
      setAsking(false);
    }
  };

  // While the resident answers.
  const waitingId = current?.status === 'WAITING' || current?.status === 'ON_MY_WAY' ? current.id : null;
  const waitingUnit = current?.unitId;
  useEffect(() => {
    if (!waitingId || !waitingUnit) return;
    let stop = false;
    const t = setInterval(async () => {
      setNow(Date.now());
      try {
        const r = (await client.graphql({ query: getDeliveryKey, variables: { buildingId, unitId: waitingUnit, id: waitingId } })) as {
          data: { getDeliveryKey: DeliveryKey };
        };
        const k = r.data.getDeliveryKey;
        if (stop || k.status === live.current?.status) return;
        haptic(k.status === 'READY' ? 'success' : 'warning');
        setFound([k]);
      } catch {
        // no signal for a moment: the next round tries again
      }
    }, POLL_MS);
    return () => { stop = true; clearInterval(t); };
  }, [waitingId, waitingUnit, buildingId]);

  const close = useCallback(
    (k: DeliveryKey, used: boolean) =>
      (client.graphql({ query: closeDeliveryKey, variables: { buildingId: k.buildingId, unitId: k.unitId, id: k.id, used } }) as Promise<unknown>).catch(() => undefined),
    [],
  );
  // Leaving without the package: the resident stops seeing the request.
  useEffect(() => () => { if (live.current && live.current.status !== 'READY') close(live.current, false); }, [close]);

  const received = () => {
    if (current) close(current, true);
    live.current = null;
    haptic('success');
    router.dismissTo({ pathname: '/(guard)/(tabs)/register', params: { tower, unit, carrier } } as never);
  };
  const again = () => {
    if (current && current.status !== 'READY') close(current, false);
    setFound(null);
  };

  // ─── 1. Who is it for? ────────────────────────────────────
  if (!current) {
    const missing = !online
      ? 'Sin internet: llama por interfón'
      : !tower || !unit.trim()
        ? 'Falta elegir el departamento'
        : residents.length > 0 && !neighbors.length
          ? `Nadie registrado en ${tower} ${unit}`
          : null;
    return (
      <View style={styles.flex}>
        <KeyboardAwareScrollView contentContainerStyle={[styles.pad, { paddingBottom: ACTION_BAR_SPACE + spacing.lg }, !online && { paddingTop: 56 }]} keyboardShouldPersistTaps="handled">
          <View>
            <Text style={styles.title}>¿Para quién es el paquete?</Text>
            <Text style={styles.lead}>Si el vecino ya dejó su clave, la verás aquí. Si no, se la pedimos.</Text>
          </View>
          <View style={styles.block}>
            <View>
              <Text style={styles.label}>Paquetería</Text>
              <SelectField value={carrier} options={COMMON_CARRIERS} onChange={setCarrier} title="Elige la paquetería" accessibilityLabel="Paquetería" customLabel="¿Otra paquetería?" customPlaceholder="Escribe el nombre" />
            </View>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <View style={{ flex: 1.3 }}>
                <Text style={styles.label}>Torre</Text>
                <SelectField value={tower} options={towers} onChange={setTower} title="Elige la torre" placeholder="Elegir" accessibilityLabel="Torre" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.label}>Depto</Text>
                <TextInput
                  style={styles.input}
                  value={unit}
                  onChangeText={(t) => setUnit(t.toUpperCase())}
                  placeholder="1003"
                  placeholderTextColor={colors.gray400}
                  keyboardType={unitKeyboard(residents.map((r) => r.unitNumber))}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  accessibilityLabel="Departamento"
                />
              </View>
            </View>
            {neighbors.length ? <Text style={styles.ok}>{neighbors.map((r) => r.fullName).join(', ')}</Text> : null}
          </View>
        </KeyboardAwareScrollView>
        <ActionBar title="Ver o pedir la clave" icon="key" onPress={() => ask()} loading={asking} missing={asking ? null : missing} />
      </View>
    );
  }

  // ─── 2. The key, or how the request is going ──────────────
  const ready = current.status === 'READY';
  const noApp = current.residentReachable === false && current.status === 'WAITING';
  const slow = current.status === 'WAITING' && now - since > PATIENCE_MS;
  const who = firstName(current.residentName) || 'El vecino';
  const info: { icon: IconName | null; title: string; text: string } =
    current.status === 'ON_MY_WAY'
      ? { icon: 'navigation', title: `${who} va para allá`, text: 'Pídele al repartidor que espere un momento.' }
      : current.status === 'NO_KEY'
        ? { icon: 'x', title: `${who} no tiene la clave`, text: 'Díselo al repartidor. Si puede dejar el paquete sin ella, continúa.' }
        : noApp
          ? { icon: 'phone-call', title: 'Llámale por interfón', text: 'En este departamento nadie recibe avisos en la app. Pídele la clave que le mandó la paquetería.' }
          : slow
            ? { icon: 'phone-call', title: 'No ha contestado', text: 'Llámale por interfón. Si manda la clave, aparecerá aquí.' }
            : { icon: null, title: 'Le avisamos al vecino', text: 'La clave aparecerá aquí en cuanto la mande.' };
  const canCall = !!phone && !ready;

  return (
    <View style={styles.flex}>
      <ScrollView contentContainerStyle={[styles.pad, !online && { paddingTop: 56 }]}>
        <Text style={styles.where}>{current.carrier} · {where}</Text>

        {ready ? (
          <>
            {found && found.length > 1 ? (
              <View style={{ gap: spacing.sm }}>
                <Text style={styles.lead}>Dejó {found.length} claves de {current.carrier}. Si una no sirve, prueba la otra.</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {found.map((k, i) => <Chip key={k.id} label={`Clave ${i + 1}`} selected={k.id === current.id} onPress={() => setPick(i)} />)}
                </View>
              </View>
            ) : null}
            <View style={styles.keyCard} accessible accessibilityLabel={`Clave del repartidor: ${(current.key ?? '').split('').join(' ')}`}>
              <Text style={styles.keyLabel}>Clave del repartidor</Text>
              <Text style={styles.key} numberOfLines={1} adjustsFontSizeToFit>{current.key}</Text>
              {current.residentName ? <Text style={styles.keyFrom}>La mandó {current.residentName}</Text> : null}
            </View>
            <View style={styles.warn}>
              <Feather name="alert-triangle" size={20} color={colors.warning} />
              <Text style={styles.warnText}>Ten el paquete en la mano antes de decirla. Con la clave, la paquetería lo da por entregado.</Text>
            </View>
          </>
        ) : (
          <View style={styles.status} accessibilityLiveRegion="polite">
            <View style={[styles.statusIcon, current.status === 'NO_KEY' && { backgroundColor: colors.errorLight }]}>
              {info.icon ? <Feather name={info.icon} size={34} color={current.status === 'NO_KEY' ? colors.error : colors.primary} /> : <ActivityIndicator size="large" color={colors.primary} />}
            </View>
            <Text style={styles.statusTitle}>{info.title}</Text>
            <Text style={styles.statusText}>{info.text}</Text>
          </View>
        )}
      </ScrollView>

      <View style={[styles.bottom, { paddingBottom: Math.max(insets.bottom, 10) + 8 }]} nativeID="key-actions">
        {canCall ? <Button title="Llamar a su teléfono" icon="phone" variant={noApp || slow || current.status === 'NO_KEY' ? 'primary' : 'secondary'} onPress={() => Linking.openURL(`tel:${phone}`)} /> : null}
        <Button title="Ya me dieron el paquete" icon="check" variant={ready ? 'primary' : 'secondary'} onPress={received} />
        {ready ? (
          <Button title="No sirvió, pedir otra" variant="ghost" onPress={() => ask(true)} loading={asking} />
        ) : (
          <Button title="Cancelar" variant="ghost" onPress={again} />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  pad: { padding: spacing.md, gap: spacing.lg },
  title: { fontFamily: fonts.display, fontSize: 26, lineHeight: 32, color: colors.text, letterSpacing: -0.4 },
  lead: { fontSize: fontSize.base, lineHeight: 22, color: colors.textMuted, marginTop: 6 },
  block: { padding: 16, borderRadius: 24, backgroundColor: colors.white, gap: spacing.md },
  label: { fontSize: fontSize.sm + 1, fontWeight: '600', color: colors.gray600, marginBottom: 6 },
  input: { backgroundColor: colors.white, borderWidth: 1.5, borderColor: colors.gray200, borderRadius: radius.md, paddingHorizontal: spacing.md, minHeight: 52, fontSize: 17, color: colors.gray900 },
  ok: { fontSize: fontSize.base, color: '#0B6B36', fontWeight: '600' },
  where: { fontFamily: fonts.displayBold, fontSize: 18, color: colors.text, textAlign: 'center' },
  keyCard: { backgroundColor: colors.ink, borderRadius: 28, paddingVertical: spacing.xl, paddingHorizontal: spacing.md, alignItems: 'center' },
  keyLabel: { fontSize: fontSize.base, fontWeight: '700', color: '#FFD166' },
  key: { fontFamily: fonts.display, fontSize: 54, lineHeight: 72, color: colors.white, letterSpacing: 4, maxWidth: '100%' },
  keyFrom: { fontSize: fontSize.base, color: 'rgba(255,255,255,0.88)' },
  warn: { flexDirection: 'row', gap: 12, padding: 16, borderRadius: 20, backgroundColor: colors.warningLight },
  warnText: { flex: 1, fontSize: fontSize.base, lineHeight: 22, fontWeight: '600', color: colors.text },
  status: { alignItems: 'center', paddingVertical: spacing.xl, paddingHorizontal: spacing.md },
  statusIcon: { width: 88, height: 88, borderRadius: 44, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primaryLight, marginBottom: spacing.lg },
  statusTitle: { fontFamily: fonts.display, fontSize: 26, lineHeight: 32, color: colors.text, textAlign: 'center' },
  statusText: { fontSize: 17, lineHeight: 25, color: colors.gray600, textAlign: 'center', marginTop: 10 },
  bottom: { gap: spacing.sm, paddingHorizontal: spacing.md, paddingTop: 12, backgroundColor: colors.background, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.gray200 },
});
