/**
 * Resident — Visitas (pases con QR)
 *
 * The resident pre-authorizes a visitor: name, start date, how many days and
 * single vs. unlimited entries. The app shows a QR (the pase.html link) the
 * resident can share; the guard scans it at the entrance to admit the visitor.
 *
 * Group passes (events): one QR for every guest; the guard counts people in
 * and the resident sees the running head count ("34 de 80 personas").
 *
 * Household staff (STAFF): recurring pass with weekdays + hours, up to a year
 * (cleaning, gardener, nanny). A visit is an "invitado" (INDIVIDUAL) or a
 * "huésped" (GUEST: stays a few days, enters freely); up to 31 days.
 *
 * Layout: active passes first (what people come back for), "Nuevo pase" opens
 * the form as a bottom sheet, the QR opens as a modal.
 */
import { useState, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Alert,
  RefreshControl,
  Modal,
  Share,
  Platform,
  Pressable,
} from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import QRCode from 'react-native-qrcode-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { listMyVisitPasses, createVisitPass, cancelVisitPass } from '../../../lib/graphql/operations';
import {
  Badge,
  Button,
  Chip,
  EmptyState,
  FadeIn,
  Field,
  haptic,
  IconBubble,
  PageHeader,
  PressableScale,
  Segmented,
  SkeletonList,
  Title,
  useTabBarSpace, KeyboardAwareScrollView, useSheetKeyboard } from '../../../components/ui';
import { RangeCalendar, dayLabel, plusDays, rangeDays, toYmd } from '../../../components/RangeCalendar';
import { colors, spacing, fontSize, radius } from '../../../lib/theme';
import { scheduleLabel, WEEK_ORDER, DAY_SHORT, VISIT_TYPE_LABEL, NO_END_DATE } from '../../../lib/passes';

type PassState = 'VALID' | 'NOT_YET' | 'EXPIRED' | 'USED_UP' | 'REVOKED' | 'OFF_SCHEDULE';
type Kind = 'INDIVIDUAL' | 'GROUP' | 'STAFF' | 'GUEST';
type Pass = {
  id: string;
  visitorName: string;
  notes?: string | null;
  towerName?: string | null;
  unitNumber?: string | null;
  validFrom: string;
  validUntil: string;
  maxUses?: number | null;
  uses: number;
  state: PassState;
  passToken: string;
  kind?: Kind | null;
  days?: number[] | null;
  startTime?: string | null;
  endTime?: string | null;
};
const isGroup = (p: Pick<Pass, 'kind'>) => p.kind === 'GROUP';

const client = generateClient();

const BADGE_BASE_URL =
  process.env.EXPO_PUBLIC_BADGE_BASE_URL ?? 'https://ferrusca08.github.io/paquetes-admin/badge.html';
const PASS_BASE_URL =
  process.env.EXPO_PUBLIC_PASS_BASE_URL ?? BADGE_BASE_URL.replace(/badge\.html$/, 'pase.html');
const passUrl = (token: string) => `${PASS_BASE_URL}#${token}`;

/** Same limits as the server. */
const MAX_DAYS = 31;
const MAX_STAFF_DAYS = 366;
/** Household staff: long passes by default (cancel it when the person stops coming). */
const STAFF_DAYS = 90;
const SHIFT_PRESETS = [
  { label: 'Mañana', start: '08:00', end: '14:00' },
  { label: 'Tarde', start: '14:00', end: '20:00' },
  { label: 'Día completo', start: '07:00', end: '19:00' },
];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** "8" → "08:00", "830" → "08:30", "8:3" → "08:30" while typing is left alone. */
function normHm(t: string) {
  const d = t.replace(/\D/g, '');
  if (d.length <= 2) return d ? `${d.padStart(2, '0')}:00` : '';
  return `${d.slice(0, -2).padStart(2, '0')}:${d.slice(-2)}`;
}
const KIND_COPY: Record<Kind, { kicker: string; icon: keyof typeof Feather.glyphMap }> = {
  INDIVIDUAL: { kicker: 'PASE DE VISITA', icon: 'user' },
  GROUP: { kicker: 'PASE GRUPAL · EVENTO', icon: 'users' },
  STAFF: { kicker: 'PERSONAL DE SERVICIO', icon: 'briefcase' },
  GUEST: { kicker: 'PASE DE HUÉSPED', icon: 'home' },
};

const STATE_UI: Record<PassState, { label: string; color: string; bg: string }> = {
  VALID: { label: 'Activo', color: colors.success, bg: colors.successLight },
  NOT_YET: { label: 'Programado', color: colors.warning, bg: colors.warningLight },
  USED_UP: { label: 'Utilizado', color: colors.gray600, bg: colors.gray100 },
  EXPIRED: { label: 'Vencido', color: colors.gray600, bg: colors.gray100 },
  REVOKED: { label: 'Cancelado', color: '#C4262B', bg: colors.errorLight },
  OFF_SCHEDULE: { label: 'Activo', color: colors.success, bg: colors.successLight },
};

/** Server validation messages → friendly Spanish. */
function friendly(msg?: string) {
  if (!msg) return 'Intenta de nuevo.';
  if (/past/i.test(msg)) return 'La fecha de inicio no puede ser en el pasado.';
  if (/at most \d+ days/i.test(msg)) return 'Un pase puede durar máximo 31 días.';
  if (/active passes/i.test(msg)) return 'Tienes demasiados pases activos. Cancela alguno primero.';
  if (/too long/i.test(msg)) return 'El texto es demasiado largo.';
  if (/invitados/i.test(msg)) return msg;
  if (/Unauthorized/i.test(msg)) return 'Tu cuenta no está vinculada a un departamento.';
  return msg;
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function fmtYmd(s: string) {
  const [, m, d] = s.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}
function fmtRange(p: Pick<Pass, 'validFrom' | 'validUntil'>) {
  if (p.validUntil === NO_END_DATE) return `Desde ${fmtYmd(p.validFrom)}, indefinido`;
  return p.validFrom === p.validUntil ? fmtYmd(p.validFrom) : `${fmtYmd(p.validFrom)} – ${fmtYmd(p.validUntil)}`;
}
function fmtEntries(p: Pick<Pass, 'maxUses' | 'uses' | 'kind'>) {
  if (isGroup(p)) {
    const n = `${p.uses} persona${p.uses === 1 ? '' : 's'}`;
    return p.maxUses == null ? `${n} han entrado` : `${p.uses} de ${p.maxUses} personas`;
  }
  if (p.kind === 'STAFF') return p.uses > 0 ? `${p.uses} entrada${p.uses === 1 ? '' : 's'}` : 'Sin entradas aún';
  if (p.maxUses == null) return p.uses > 0 ? `Ilimitadas · ${p.uses} usada${p.uses === 1 ? '' : 's'}` : 'Entradas ilimitadas';
  if (p.maxUses === 1) return 'Una entrada';
  return `${Math.max(p.maxUses - p.uses, 0)} de ${p.maxUses} entradas`;
}

export default function VisitPassesScreen() {
  const bottom = useTabBarSpace();
  const insets = useSafeAreaInsets();
  const sheetKb = useSheetKeyboard();
  const [passes, setPasses] = useState<Pass[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tab, setTab] = useState<'active' | 'past'>('active');
  const [refreshing, setRefreshing] = useState(false);

  // Form (bottom sheet)
  const [formOpen, setFormOpen] = useState(false);
  const [kind, setKind] = useState<Kind>('INDIVIDUAL');
  const [staffDays, setStaffDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [startTime, setStartTime] = useState('08:00');
  const [endTime, setEndTime] = useState('14:00');
  const [guestCap, setGuestCap] = useState('');
  const [visitorName, setVisitorName] = useState('');
  const [nameError, setNameError] = useState('');
  const [range, setRange] = useState(() => ({ from: toYmd(new Date()), to: toYmd(new Date()) }));
  const isVisit = kind === 'INDIVIDUAL' || kind === 'GUEST';
  // No end date: it works until they cancel it.
  const [forever, setForever] = useState(false);
  // Calendar shown under "Desde" or "Hasta"; closed until one is tapped.
  const [picking, setPicking] = useState<'from' | 'to' | null>(null);
  const maxDays = kind === 'STAFF' ? MAX_STAFF_DAYS : MAX_DAYS;
  const pickDay = (d: string) => {
    if (picking === 'to') setRange((r) => ({ ...r, to: d }));
    else {
      // Moving the start keeps the length for staff; for visits only what no longer fits changes.
      setRange((r) => {
        if (kind === 'STAFF') return { from: d, to: plusDays(d, rangeDays(r.from, r.to) - 1) };
        const last = plusDays(d, MAX_DAYS - 1);
        return { from: d, to: r.to < d ? d : r.to > last ? last : r.to };
      });
    }
    setPicking(null);
  };
  // Until they choose: once for a one-day guest, freely when they stay.
  const [entries, setEntries] = useState<'one' | 'many' | null>(null);
  const unlimited = entries ? entries === 'many' : kind === 'GUEST' || forever || range.from !== range.to;
  const [notes, setNotes] = useState('');
  const [creating, setCreating] = useState(false);

  // QR modal
  const [shown, setShown] = useState<Pass | null>(null);

  const load = useCallback(async () => {
    try {
      const r = (await client.graphql({ query: listMyVisitPasses })) as {
        data: { listMyVisitPasses: { items: Pass[] } };
      };
      setPasses(r.data.listMyVisitPasses.items || []);
      setFailed(false);
    } catch {
      setFailed(true);
      setPasses((prev) => prev ?? []);
    }
  }, []);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  // Live head count while an event pass is open.
  const shownGroupId = shown && isGroup(shown) ? shown.id : null;
  useEffect(() => {
    if (!shownGroupId) return;
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [shownGroupId, load]);
  useEffect(() => {
    if (!shownGroupId || !passes) return;
    const fresh = passes.find((p) => p.id === shownGroupId);
    if (fresh) setShown((cur) => (cur && cur.id === fresh.id && cur.uses !== fresh.uses ? fresh : cur));
  }, [passes, shownGroupId]);

  const all = passes ?? [];
  const isLive = (p: Pass) => p.state === 'VALID' || p.state === 'NOT_YET' || p.state === 'OFF_SCHEDULE';
  const active = all.filter(isLive);
  const past = all.filter((p) => !isLive(p));
  const list = tab === 'active' ? active : past.slice(0, 30);

  const resetDates = (k: Kind) => {
    const today = toYmd(new Date());
    setRange({ from: today, to: k === 'STAFF' ? plusDays(today, STAFF_DAYS - 1) : today });
    setForever(false);
    setPicking(null);
  };
  const openForm = () => {
    setNameError('');
    resetDates(kind);
    setFormOpen(true);
  };

  // "Viene una visita" on the home screen opens the form right away.
  const params = useLocalSearchParams<{ new?: string }>();
  useEffect(() => {
    if (params.new !== '1') return;
    router.setParams({ new: undefined as any });
    openForm();
  }, [params.new]);

  const handleCreate = async () => {
    const name = visitorName.trim();
    const group = kind === 'GROUP';
    const staff = kind === 'STAFF';
    if (!name) {
      setNameError(group ? 'Escribe el nombre del evento.' : staff ? 'Escribe el nombre de la persona.' : 'Escribe el nombre de tu visita.');
      haptic('error');
      return;
    }
    if (staff) {
      if (!staffDays.length) {
        Alert.alert('Elige los días', 'Marca los días de la semana en que viene.');
        return;
      }
      if (!HM.test(startTime) || !HM.test(endTime)) {
        Alert.alert('Revisa el horario', 'Escribe las horas como 08:00 y 14:00.');
        return;
      }
      if (endTime <= startTime) {
        Alert.alert('Revisa el horario', 'La hora de salida debe ser después de la de entrada.');
        return;
      }
    }
    const cap = guestCap.trim() ? parseInt(guestCap, 10) : null;
    if (group && cap != null && (!Number.isFinite(cap) || cap < 1 || cap > 1000)) {
      Alert.alert('Revisa los invitados', 'Escribe un número entre 1 y 1000, o déjalo vacío para no poner límite.');
      return;
    }
    const input = {
      visitorName: name,
      validFrom: range.from,
      validUntil: forever && !group ? NO_END_DATE : range.to,
      // Staff: unlimited entries within their schedule.
      maxUses: group ? cap : staff || unlimited ? null : 1,
      notes: notes.trim() || null,
      kind,
      ...(staff ? { days: staffDays, startTime, endTime } : {}),
    };
    setCreating(true);
    try {
      const r = (await client.graphql({ query: createVisitPass, variables: { input } })) as {
        data: { createVisitPass: Pass };
      };
      haptic('success');
      setVisitorName('');
      setNotes('');
      setGuestCap('');
      setEntries(null);
      setFormOpen(false);
      setTab('active');
      setShown(r.data.createVisitPass);
      load();
    } catch (e) {
      const msg = (e as { errors?: { message: string }[] })?.errors?.[0]?.message;
      haptic('error');
      Alert.alert('No se pudo crear el pase', friendly(msg));
    } finally {
      setCreating(false);
    }
  };

  const handleShare = async (p: Pass) => {
    const url = passUrl(p.passToken);
    const message = isGroup(p)
      ? `¡Estás invitado a ${p.visitorName}! (${fmtRange(p)}). ` +
        `Muestra este código QR al guardia en la entrada; es el mismo para todos los invitados:\n${url}`
      : p.kind === 'STAFF'
        ? `Hola ${p.visitorName}, este es tu pase de acceso (${scheduleLabel(p)}${p.validUntil === NO_END_DATE ? '' : `, hasta el ${fmtYmd(p.validUntil)}`}). ` +
          `Muestra el código QR al guardia cada vez que llegues:\n${url}`
        : p.maxUses == null
          ? `Hola ${p.visitorName}, este es tu pase de visita (${fmtRange(p)}). ` +
            `Puedes entrar y salir las veces que necesites mostrando el código QR al guardia:\n${url}`
          : `Hola ${p.visitorName}, este es tu pase de visita (${fmtRange(p)}). ` +
            `Muestra el código QR al guardia en la entrada:\n${url}`;
    await Share.share({ message });
  };

  const handleCancel = (p: Pass) => {
    Alert.alert('Cancelar pase', isGroup(p) ? `Ningún invitado de "${p.visitorName}" podrá entrar con este pase.` : `${p.visitorName} ya no podrá entrar con este pase.`, [
      { text: 'Volver', style: 'cancel' },
      {
        text: 'Cancelar pase',
        style: 'destructive',
        onPress: async () => {
          try {
            await client.graphql({ query: cancelVisitPass, variables: { passId: p.id } });
            haptic('success');
            setShown(null);
            load();
          } catch {
            Alert.alert('Error', 'No se pudo cancelar el pase');
          }
        },
      },
    ]);
  };

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  return (
    <View style={styles.flex}>
      <PageHeader
        title="Visitas"
        subtitle="Mándales un QR y entran sin que te llamen"
        right={<Button title="Nuevo" icon="plus" size="md" onPress={openForm} style={{ paddingHorizontal: 14 }} />}
      />
      <View style={styles.segWrap}>
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: 'active', label: 'Activos', count: active.length },
            { value: 'past', label: 'Anteriores' },
          ]}
        />
      </View>

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottom }]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
      >
        {passes === null ? (
          <SkeletonList rows={3} />
        ) : failed && all.length === 0 ? (
          <EmptyState icon="wifi-off" title="No pudimos cargar tus pases" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={onRefresh} />
        ) : list.length === 0 ? (
          tab === 'active' ? (
            <EmptyState
              icon="user-plus"
              title="¿Esperas a alguien?"
              text="Crea un pase y compártelo. Tu visita solo muestra el QR en la entrada y el guardia la deja pasar."
              action="Crear pase de visita"
              onAction={openForm}
            />
          ) : (
            <EmptyState icon="clock" title="Sin pases anteriores" text="Aquí verás los pases usados, vencidos o cancelados." />
          )
        ) : (
          <View style={{ gap: spacing.sm }}>
            {list.map((p, i) => (
              <FadeIn key={p.id} index={i}>
                <PassRow p={p} onPress={tab === 'active' ? () => setShown(p) : undefined} />
              </FadeIn>
            ))}
          </View>
        )}

        {tab === 'active' && active.length > 0 ? (
          <View style={styles.tip}>
            <Feather name="info" size={16} color={colors.primary} />
            <Text style={styles.tipText}>Toca un pase para ver su código QR o compartirlo por WhatsApp.</Text>
          </View>
        ) : null}
      </ScrollView>

      {/* New pass — bottom sheet */}
      <Modal visible={formOpen} transparent animationType="slide" onRequestClose={() => setFormOpen(false)}>
        <View style={styles.sheetBackdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setFormOpen(false)} accessibilityLabel="Cerrar" />
          <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.md }, sheetKb.sheetStyle]}>
            <View style={styles.grabber} />
            <View style={styles.sheetHead}>
              <Title size="lg">{kind === 'GROUP' ? 'Pase para tu evento' : kind === 'STAFF' ? 'Pase para tu personal' : '¿Quién viene?'}</Title>
              <Pressable onPress={() => setFormOpen(false)} hitSlop={10} style={styles.close} accessibilityRole="button" accessibilityLabel="Cerrar">
                <Feather name="x" size={22} color={colors.gray600} />
              </Pressable>
            </View>
            <KeyboardAwareScrollView keyboardPadding={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: spacing.md, paddingBottom: spacing.sm }}>
              <View>
                <Segmented
                  value={kind === 'GUEST' ? 'INDIVIDUAL' : kind}
                  onChange={(v) => {
                    setKind(v);
                    setNameError('');
                    setEntries(null);
                    setPicking(null);
                    // Staff passes last months; the others share the dates already picked.
                    if ((v === 'STAFF') !== (kind === 'STAFF')) resetDates(v);
                  }}
                  options={[
                    { value: 'INDIVIDUAL', label: 'Visita' },
                    { value: 'STAFF', label: 'Personal' },
                    { value: 'GROUP', label: 'Evento' },
                  ]}
                />
                <Text style={[styles.helper, { fontSize: fontSize.sm + 1 }]}>
                  {kind === 'GROUP'
                    ? 'Un solo QR para todos tus invitados.'
                    : kind === 'STAFF'
                      ? 'Limpieza, jardinero, niñera: entra solo los días y horas que elijas.'
                      : 'Un QR para quien viene a tu departamento.'}
                </Text>
              </View>

              <Field
                label={kind === 'GROUP' ? 'Nombre del evento' : kind === 'STAFF' ? 'Nombre y actividad' : 'Nombre de la visita'}
                icon={kind === 'GROUP' ? 'gift' : KIND_COPY[kind].icon}
                value={visitorName}
                onChangeText={(t) => {
                  setVisitorName(t);
                  if (nameError) setNameError('');
                }}
                placeholder={kind === 'GROUP' ? 'Ej. Cumpleaños de Sofía' : kind === 'STAFF' ? 'Ej. Rosa Martínez (limpieza)' : 'Ej. Ana Torres'}
                maxLength={80}
                autoCapitalize={kind === 'GROUP' ? 'sentences' : 'words'}
                error={nameError}
              />

              {isVisit ? (
                <View>
                  <Text style={styles.label}>Tipo de visita</Text>
                  <Segmented
                    value={kind}
                    onChange={(v) => { setKind(v); setEntries(null); }}
                    options={[
                      { value: 'INDIVIDUAL', label: 'Invitado' },
                      { value: 'GUEST', label: 'Huésped' },
                    ]}
                  />
                  <Text style={styles.helper}>{kind === 'GUEST' ? 'Se queda contigo y entra y sale libremente.' : 'Viene a verte.'}</Text>
                </View>
              ) : null}

              {kind === 'GROUP' ? (
                <View>
                  <Text style={styles.label}>¿Qué día es?</Text>
                  <RangeCalendar
                    from={range.from}
                    to={range.to}
                    onChange={(from, to) => setRange({ from, to })}
                    maxDays={MAX_DAYS}
                    hint="Si dura más de un día, toca el último."
                  />
                </View>
              ) : (
                <View>
                  <View style={styles.validHead}>
                    <Text style={[styles.label, { flex: 1, marginBottom: 0 }]}>Válido</Text>
                    <Toggle label="Indefinido" value={forever} onChange={(v) => { setForever(v); setPicking(null); }} hint="El pase sirve hasta que lo canceles" />
                  </View>
                  <View style={styles.dates}>
                    <DateField label="Desde" value={dayLabel(range.from)} open={picking === 'from'} onPress={() => setPicking((p) => (p === 'from' ? null : 'from'))} />
                    <DateField
                      label="Hasta"
                      value={forever ? 'Indefinido' : dayLabel(range.to)}
                      open={picking === 'to'}
                      onPress={() => { setForever(false); setPicking((p) => (p === 'to' ? null : 'to')); }}
                    />
                  </View>
                  {forever ? <Text style={styles.helper}>Sirve hasta que lo canceles.</Text> : null}
                  {picking ? (
                    <View style={{ marginTop: spacing.sm }}>
                      <RangeCalendar
                        key={picking}
                        single
                        plain
                        from={range.from}
                        to={forever ? range.from : range.to}
                        startAt={picking === 'to' ? range.to : range.from}
                        onChange={pickDay}
                        firstDay={picking === 'to' ? range.from : undefined}
                        lastDay={picking === 'to' ? plusDays(range.from, maxDays - 1) : undefined}
                      />
                      {picking === 'to' && isVisit ? <Text style={styles.helper}>Hasta {MAX_DAYS} días. Si necesitas más, usa Indefinido.</Text> : null}
                    </View>
                  ) : null}
                </View>
              )}

              {kind === 'STAFF' ? (
                <>
                  <View>
                    <Text style={styles.label}>¿Qué días de la semana?</Text>
                    <View style={styles.weekRow}>
                      {WEEK_ORDER.map((d) => {
                        const on = staffDays.includes(d);
                        return (
                          <Pressable
                            key={d}
                            style={[styles.weekDay, on && styles.dayOn]}
                            onPress={() => {
                              haptic('select');
                              setStaffDays((xs) => (on ? xs.filter((x) => x !== d) : [...xs, d]));
                            }}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked: on }}
                            accessibilityLabel={DAY_SHORT[d]}
                          >
                            <Text style={[styles.dayLabel, on && styles.dayTextOn]}>{DAY_SHORT[d]}</Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                  <View>
                    <Text style={styles.label}>Horario</Text>
                    <View style={styles.chips}>
                      {SHIFT_PRESETS.map((s) => (
                        <Chip
                          key={s.label}
                          label={`${s.label} · ${s.start}–${s.end}`}
                          selected={startTime === s.start && endTime === s.end}
                          onPress={() => { setStartTime(s.start); setEndTime(s.end); }}
                        />
                      ))}
                    </View>
                    <View style={styles.timeRow}>
                      <Field
                        label="Entrada"
                        icon="log-in"
                        value={startTime}
                        onChangeText={(t) => setStartTime(t.replace(/[^\d:]/g, '').slice(0, 5))}
                        onBlur={() => setStartTime((t) => (HM.test(t) ? t : normHm(t)))}
                        keyboardType="numbers-and-punctuation"
                        placeholder="08:00"
                        style={{ flex: 1 }}
                      />
                      <Field
                        label="Salida"
                        icon="log-out"
                        value={endTime}
                        onChangeText={(t) => setEndTime(t.replace(/[^\d:]/g, '').slice(0, 5))}
                        onBlur={() => setEndTime((t) => (HM.test(t) ? t : normHm(t)))}
                        keyboardType="numbers-and-punctuation"
                        placeholder="14:00"
                        style={{ flex: 1 }}
                      />
                    </View>
                    <Text style={styles.helper}>Puede llegar hasta 15 minutos antes. Fuera de este horario la caseta no la deja pasar.</Text>
                  </View>
                </>
              ) : null}

              {kind === 'STAFF' ? null : kind === 'GROUP' ? (
                <Field
                  label="¿Cuántos invitados esperas? (opcional)"
                  helper="Cuando entre ese número de personas, el pase deja de funcionar. Déjalo vacío para no poner límite."
                  icon="users"
                  value={guestCap}
                  onChangeText={(t) => setGuestCap(t.replace(/\D/g, '').slice(0, 4))}
                  keyboardType="number-pad"
                  placeholder="Ej. 40"
                />
              ) : (
              <View>
                <Text style={styles.label}>¿Cuántas veces entra?</Text>
                <Segmented
                  value={unlimited ? 'many' : 'one'}
                  onChange={setEntries}
                  options={[
                    { value: 'one', label: 'Una vez' },
                    { value: 'many', label: 'Varias veces' },
                  ]}
                />
                <Text style={styles.helper}>
                  {unlimited
                    ? 'Las que necesite mientras dure el pase.'
                    : 'El pase deja de servir cuando entra.'}
                </Text>
              </View>
              )}

              <Field
                label="Nota para el guardia (opcional)"
                icon="message-circle"
                value={notes}
                onChangeText={setNotes}
                placeholder="Ej. Viene en auto rojo"
                maxLength={200}
              />
            </KeyboardAwareScrollView>
            {nameError ? <Text style={[styles.error, { textAlign: 'center' }]}>{nameError}</Text> : null}
            <Button title="Crear pase" icon="maximize" onPress={handleCreate} loading={creating} style={{ marginTop: spacing.sm }} />
          </View>
        </View>
      </Modal>

      {/* QR modal */}
      <Modal visible={!!shown} transparent animationType="fade" onRequestClose={() => setShown(null)}>
        <View style={styles.qrBackdrop}>
          {shown && (
            <View style={styles.qrCard}>
              <Text style={styles.qrKicker}>{KIND_COPY[shown.kind ?? 'INDIVIDUAL'].kicker}</Text>
              <Title size="xl" style={{ textAlign: 'center', marginTop: 4 }}>{shown.visitorName}</Title>
              <View style={{ alignSelf: 'center', marginTop: 8 }}>
                <Badge label={`${fmtRange(shown)} · ${fmtEntries(shown)}`} color={colors.primaryDark} bg={colors.primaryLight} icon="calendar" />
              </View>
              {VISIT_TYPE_LABEL[shown.kind ?? 'INDIVIDUAL'] ? (
                <View style={{ alignSelf: 'center', marginTop: 6 }}>
                  <Badge label={VISIT_TYPE_LABEL[shown.kind ?? 'INDIVIDUAL']!} color={colors.gray700} bg={colors.gray100} />
                </View>
              ) : null}
              {shown.kind === 'STAFF' ? (
                <View style={{ alignSelf: 'center', marginTop: 6 }}>
                  <Badge label={scheduleLabel(shown)} color={colors.gray700} bg={colors.gray100} icon="clock" />
                </View>
              ) : null}
              <View style={styles.qrBox} accessibilityLabel="Código QR del pase">
                <QRCode value={passUrl(shown.passToken)} size={208} color={colors.ink} backgroundColor={colors.white} />
              </View>
              {isGroup(shown) ? (
                <View style={styles.countBox} accessibilityLabel={`Han entrado ${shown.uses} personas`}>
                  <Text style={styles.countNum}>{shown.uses}{shown.maxUses != null ? <Text style={styles.countOf}> / {shown.maxUses}</Text> : null}</Text>
                  <Text style={styles.countLabel}>persona{shown.uses === 1 ? '' : 's'} han entrado</Text>
                  {shown.maxUses != null ? (
                    <View style={styles.bar}><View style={[styles.barFill, { width: `${Math.min(100, (shown.uses / shown.maxUses) * 100)}%` }]} /></View>
                  ) : null}
                </View>
              ) : null}
              <Text style={styles.qrHint}>
                {isGroup(shown)
                  ? 'Es el mismo código para todos tus invitados. El guardia lo escanea en la entrada.'
                  : shown.kind === 'STAFF'
                    ? 'Lo usa cada vez que llega. Cancélalo cuando deje de venir.'
                    : 'El guardia escanea este código en la entrada.'}
              </Text>

              <Button
                title={isGroup(shown) ? 'Enviar a mis invitados' : `Enviar a ${shown.visitorName.split(' ')[0]}`}
                icon="share-2"
                onPress={() => handleShare(shown)}
              />
              <View style={styles.qrActions}>
                <Button title="Cancelar pase" variant="danger" size="md" onPress={() => handleCancel(shown)} style={{ flex: 1 }} />
                <Button title="Cerrar" variant="ghost" size="md" onPress={() => setShown(null)} style={{ flex: 1 }} />
              </View>
            </View>
          )}
        </View>
      </Modal>
    </View>
  );
}

/** Drawn here, not the system switch: same look and size on every phone. The word is part of the target. */
function Toggle({ label, value, onChange, hint }: { label: string; value: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <Pressable
      onPress={() => { haptic('select'); onChange(!value); }}
      style={styles.toggle}
      accessibilityRole="switch"
      accessibilityState={{ checked: value }}
      accessibilityLabel={label}
      accessibilityHint={hint}
    >
      <Text style={[styles.toggleText, value && { color: colors.primaryDark }]}>{label}</Text>
      <View style={[styles.track, value && styles.trackOn]}>
        <View style={styles.thumb} />
      </View>
    </Pressable>
  );
}

function DateField({ label, value, open, onPress }: { label: string; value: string; open: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={() => { haptic('select'); onPress(); }}
      style={[styles.dateField, open && styles.dateFieldOn]}
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={`${label}: ${value}. ${open ? 'Cerrar' : 'Abrir'} calendario`}
    >
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.dateLabel}>{label}</Text>
        <Text style={styles.dateValue} numberOfLines={1}>{value.charAt(0).toUpperCase() + value.slice(1)}</Text>
      </View>
      <Feather name="calendar" size={18} color={colors.primary} />
    </Pressable>
  );
}

function PassRow({ p, onPress }: { p: Pass; onPress?: () => void }) {
  const ui = STATE_UI[p.state];
  const body = (
    <>
      <IconBubble
        icon={p.kind === 'STAFF' || isGroup(p) ? KIND_COPY[p.kind!].icon : p.maxUses == null ? 'repeat' : 'user'}
        color={ui.color}
        bg={ui.bg}
        size={44}
      />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.rowName} numberOfLines={1}>{p.visitorName}</Text>
        <Text style={styles.rowMeta} numberOfLines={2}>
          {p.kind === 'STAFF' ? `${scheduleLabel(p)} · ${p.validUntil === NO_END_DATE ? 'indefinido' : `hasta ${fmtYmd(p.validUntil)}`}` : `${fmtRange(p)} · ${fmtEntries(p)}`}
        </Text>
        <View style={{ marginTop: 6, flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          <Badge label={ui.label} color={ui.color} bg={ui.bg} />
          {VISIT_TYPE_LABEL[p.kind ?? 'INDIVIDUAL'] ? <Badge label={VISIT_TYPE_LABEL[p.kind ?? 'INDIVIDUAL']!} color={colors.gray700} bg={colors.gray100} /> : null}
        </View>
      </View>
      {onPress ? (
        <View style={styles.qrMini}>
          <Feather name="maximize" size={18} color={colors.primary} />
        </View>
      ) : null}
    </>
  );
  if (!onPress) return <View style={styles.row}>{body}</View>;
  return (
    <PressableScale style={styles.row} scaleTo={0.985} onPress={onPress} accessibilityRole="button" accessibilityLabel={`Pase de ${p.visitorName}, ${ui.label}. Ver código QR`}>
      {body}
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  segWrap: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.md },
  content: { paddingHorizontal: spacing.md },

  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.gray100,
    padding: 14,
  },
  rowName: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  rowMeta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 2 },
  qrMini: { width: 44, height: 44, borderRadius: 14, backgroundColor: colors.primaryLight, alignItems: 'center', justifyContent: 'center' },

  tip: { flexDirection: 'row', gap: 8, alignItems: 'center', marginTop: spacing.md, paddingHorizontal: 4 },
  tipText: { flex: 1, fontSize: fontSize.xs, color: colors.textMuted },

  sheetBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.overlay },
  sheet: {
    backgroundColor: colors.white,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    paddingHorizontal: spacing.md,
    paddingTop: 8,
    maxHeight: '92%',
  },
  grabber: { alignSelf: 'center', width: 40, height: 5, borderRadius: 3, backgroundColor: colors.gray300, marginBottom: 8 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: spacing.sm },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: -10 },
  label: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray700, marginBottom: 8 },
  helper: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 8, lineHeight: 17 },
  dates: { flexDirection: 'row', gap: spacing.sm },
  dateField: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 60, paddingHorizontal: 14, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.gray200, backgroundColor: colors.white },
  dateFieldOn: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
  dateLabel: { fontSize: fontSize.xs, color: colors.textMuted, fontWeight: '600' },
  dateValue: { fontSize: fontSize.base, color: colors.text, fontWeight: '700', marginTop: 2 },
  validHead: { flexDirection: 'row', alignItems: 'center', marginBottom: 4 },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44, paddingLeft: 12 },
  toggleText: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray600 },
  track: { width: 52, height: 32, borderRadius: 16, padding: 3, backgroundColor: colors.gray400, alignItems: 'flex-start' },
  trackOn: { backgroundColor: colors.primary, alignItems: 'flex-end' },
  thumb: { width: 26, height: 26, borderRadius: 13, backgroundColor: colors.white },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },

  dayOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  dayLabel: { fontSize: fontSize.sm, fontWeight: '700', color: colors.gray800 },
  error: { fontSize: fontSize.sm, color: colors.error, marginTop: 8 },
  dayTextOn: { color: colors.white },
  weekRow: { flexDirection: 'row', gap: 6 },
  weekDay: {
    flex: 1,
    minHeight: 44,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.gray200,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.white,
  },
  timeRow: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },

  qrBackdrop: { flex: 1, backgroundColor: colors.overlay, justifyContent: 'center', padding: spacing.md },
  qrCard: { backgroundColor: colors.white, borderRadius: radius.xl, padding: spacing.lg, maxWidth: 420, width: '100%', alignSelf: 'center' },
  qrKicker: { fontSize: fontSize.xs, fontWeight: '800', letterSpacing: 1.4, color: colors.accentText, textAlign: 'center' },
  qrBox: { alignSelf: 'center', padding: 14, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.gray200, marginTop: spacing.md },
  qrHint: { fontSize: fontSize.xs, color: colors.textMuted, textAlign: 'center', marginTop: spacing.sm, marginBottom: spacing.md },
  qrActions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  countBox: { alignItems: 'center', marginTop: spacing.md, gap: 2 },
  countNum: { fontSize: 34, fontWeight: '800', color: colors.ink },
  countOf: { fontSize: fontSize.lg, fontWeight: '700', color: colors.textMuted },
  countLabel: { fontSize: fontSize.sm, color: colors.textMuted },
  bar: { alignSelf: 'stretch', height: 8, borderRadius: 4, backgroundColor: colors.gray100, marginTop: 8, overflow: 'hidden' },
  barFill: { height: 8, borderRadius: 4, backgroundColor: colors.success },
});
