import { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  FlatList,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
  Modal,
  Alert,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import {
  listAmenities,
  getAmenityAvailability,
  listMyReservations,
  createReservation,
  cancelReservation,
} from '../../../lib/graphql/operations';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PAY_STATUS, payNotice, pesos, untilText, type ReservationPayment } from '../../../lib/reservationPay';
import { Badge, Button, PageHeader, Segmented, haptic } from '../../../components/ui';
import { Done, type DoneInfo } from '../../../components/flow';
import { TimeRangeSlider, lengthLabel } from '../../../components/TimeRangeSlider';
import { RangeCalendar, plusDays, toYmd as ymd } from '../../../components/RangeCalendar';
import { colors, spacing, fontSize, radius } from '../../../lib/theme';

type Amenity = {
  id: string;
  name: string;
  category?: string;
  description?: string;
  capacity: number;
  slotMinutes: number;
  /** Chosen by the administration: fixed turns, free start and end, or the whole day. */
  bookingMode: 'BLOCKS' | 'FREE' | 'FULL_DAY';
  openTime: string;
  closeTime: string;
  days: number[];
  requiresPayment?: boolean;
  price?: number | null;
  status: 'ACTIVE' | 'OUT_OF_SERVICE';
};
type Slot = { startTime: string; endTime: string; available: number };
type Reservation = {
  id: string;
  amenityName: string;
  date: string;
  startTime: string;
  endTime: string;
  fullDay?: boolean | null;
  payment?: ReservationPayment | null;
};
const MODE_TEXT: Record<Amenity['bookingMode'], string> = { BLOCKS: 'Por turnos', FREE: 'Tú eliges la hora', FULL_DAY: 'Día completo' };
const hours = (r: Pick<Reservation, 'startTime' | 'endTime' | 'fullDay'>) => (r.fullDay ? 'todo el día' : `de ${r.startTime} a ${r.endTime}`);

const client = generateClient();
/** How far ahead a space can be booked, today included. */
const DAYS_AHEAD = 21;
const noon = (day: string) => new Date(`${day}T12:00:00`);
const cap1 = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const longDay = (d: Date) => cap1(d.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' }));
const shortDay = (d: Date) => (ymd(d) === ymd(new Date()) ? 'hoy' : d.toLocaleDateString('es-MX', { weekday: 'long' }));

export default function AmenitiesScreen() {
  const { user } = useAuth();
  const [tab, setTab] = useState<'available' | 'active'>('available');
  // An approved booking's notice opens the list where it is.
  const params = useLocalSearchParams<{ tab?: string }>();
  useEffect(() => {
    if (params.tab !== 'mine') return;
    router.setParams({ tab: undefined as any });
    setTab('active');
  }, [params.tab]);
  const [amenities, setAmenities] = useState<Amenity[]>([]);
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // reservation modal
  const [picked, setPicked] = useState<Amenity | null>(null);
  const [date, setDate] = useState<Date | null>(null);
  const [slots, setSlots] = useState<Slot[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [booking, setBooking] = useState(false);
  // Chosen time; nothing is booked until the button is pressed.
  const [slot, setSlot] = useState<Slot | null>(null);
  const [done, setDone] = useState<DoneInfo | null>(null);
  const [dragging, setDragging] = useState(false);
  const mode = picked?.bookingMode ?? 'BLOCKS';
  const insets = useSafeAreaInsets();

  const load = useCallback(async () => {
    if (!user?.buildingId || !user?.residentId) return;
    try {
      const [a, r] = await Promise.all([
        client.graphql({ query: listAmenities, variables: { buildingId: user.buildingId } }),
        client.graphql({ query: listMyReservations, variables: { residentId: user.residentId } }),
      ]);
      setAmenities(
        (a as { data: { listAmenities: { items: Amenity[] } } }).data.listAmenities.items.filter(
          (x) => x.status === 'ACTIVE',
        ),
      );
      setReservations(
        (r as { data: { listMyReservations: { items: Reservation[] } } }).data.listMyReservations.items,
      );
    } catch {
      Alert.alert('Error', 'No se pudieron cargar las amenidades');
    }
  }, [user?.buildingId, user?.residentId]);

  // Every time the tab opens: the assistant may have booked something meanwhile.
  useFocusEffect(useCallback(() => { load().finally(() => setLoading(false)); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  // ─── reservation flow ───────────────────────────────────────
  const openReserve = (a: Amenity) => {
    setPicked(a);
    setSlots([]);
    // Start on the first open day, so times show without another tap.
    const today = ymd(new Date());
    const first = Array.from({ length: DAYS_AHEAD }, (_, i) => plusDays(today, i)).find((d) => isOpen(a, d));
    if (first) pickDate(a, noon(first));
    else setDate(null);
  };
  const closeReserve = () => setPicked(null);

  const isOpen = (a: Amenity, day: string) => a.days.includes(noon(day).getDay());

  // Tapping days quickly: only the answer for the last one counts.
  const asked = useRef(0);
  const pickDate = async (a: Amenity, d: Date) => {
    const mine = ++asked.current;
    setDate(d);
    setSlot(null);
    setSlots([]);
    setSlotsLoading(true);
    try {
      const r = await client.graphql({
        query: getAmenityAvailability,
        variables: { buildingId: user!.buildingId, amenityId: a.id, date: ymd(d) },
      });
      if (mine !== asked.current) return;
      const list = (r as { data: { getAmenityAvailability: Slot[] } }).data.getAmenityAvailability;
      setSlots(list);
      // A whole day has nothing else to choose.
      if (a.bookingMode === 'FULL_DAY' && list[0]?.available > 0) setSlot(list[0]);
    } catch {
      if (mine === asked.current) Alert.alert('No se pudieron cargar los horarios', 'Revisa tu conexión e intenta de nuevo.');
    } finally {
      if (mine === asked.current) setSlotsLoading(false);
    }
  };

  const confirm = async (slot: Slot) => {
    if (!picked || !date) return;
    setBooking(true);
    try {
      const res = (await client.graphql({
        query: createReservation,
        variables: {
          input: {
            buildingId: user!.buildingId,
            amenityId: picked.id,
            residentId: user!.residentId,
            date: ymd(date),
            startTime: slot.startTime,
            ...(mode === 'FREE' ? { endTime: slot.endTime } : {}),
          },
        },
      })) as { data: { createReservation: Reservation } };
      const booked = res.data.createReservation;
      closeReserve();
      await load();
      setTab('active');
      if (booked.payment) {
        setDone({
          tone: 'payment',
          title: 'Esta amenidad requiere pago',
          text: `Apartamos ${picked.name} para el ${longDay(date).toLowerCase()}. ${payNotice(booked.payment.payBy)}`,
          next: { label: 'Ver datos para pagar', icon: 'credit-card', onPress: () => openPayment(booked.id) },
          close: { label: 'Pagar después' },
        });
        return;
      }
      setDone({
        title: `${picked.name}, reservado`,
        text: `${longDay(date)}, ${hours({ ...slot, fullDay: mode === 'FULL_DAY' })}. Lo ves en Mis reservas.`,
      });
    } catch (e) {
      const gqlMsg = (e as { errors?: { message?: string }[] })?.errors?.[0]?.message;
      const msg = gqlMsg || (e instanceof Error ? e.message : 'No se pudo reservar');
      Alert.alert('No se pudo reservar', msg);
      // refresh slots so a taken block updates
      pickDate(picked, date);
    } finally {
      setBooking(false);
    }
  };

  const openPayment = (id: string) => router.push({ pathname: '/(resident)/amenity-payment', params: { id } } as never);

  const cancel = (r: Reservation) => {
    // Money already sent is settled with the administration, not by the app.
    const paid = r.payment && r.payment.status !== 'PENDING' ? ' Ya enviaste tu pago: para la devolución habla con la administración.' : '';
    Alert.alert('Cancelar reserva', `¿Cancelar ${r.amenityName} del ${longDay(new Date(`${r.date}T12:00:00`)).toLowerCase()}, ${hours(r)}?${paid}`, [
      { text: 'No', style: 'cancel' },
      {
        text: 'Sí, cancelar',
        style: 'destructive',
        onPress: async () => {
          try {
            await client.graphql({
              query: cancelReservation,
              variables: { buildingId: user!.buildingId, reservationId: r.id },
            });
            await load();
          } catch (e) {
            Alert.alert('No se pudo cancelar', (e as { errors?: { message?: string }[] })?.errors?.[0]?.message ?? 'Revisa tu conexión e intenta de nuevo.');
          }
        },
      },
    ]);
  };

  if (!user?.residentId) {
    return (
      <View style={styles.center}>
        <Feather name="user" size={48} color={colors.gray400} style={{ marginBottom: spacing.md }} />
        <Text style={styles.emptyTitle}>Perfil no vinculado</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <PageHeader title="Reservar" subtitle="Elige un espacio" />
      <View style={{ paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.xs }}>
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: 'available', label: 'Espacios' },
            { value: 'active', label: 'Mis reservas', count: reservations.length },
          ]}
        />
      </View>

      {loading ? (
        <View style={styles.center}><ActivityIndicator size="large" color={colors.primary} /></View>
      ) : tab === 'available' ? (
        <FlatList
          data={amenities}
          keyExtractor={(i) => i.id}
          contentContainerStyle={amenities.length === 0 ? styles.centerContent : styles.list}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
          ListEmptyComponent={<Empty icon="calendar" title="Sin amenidades" text="Aún no hay amenidades disponibles." />}
          renderItem={({ item }) => <AmenityBanner amenity={item} onPress={() => openReserve(item)} />}
        />
      ) : (
        <FlatList
          data={reservations}
          keyExtractor={(i) => i.id}
          contentContainerStyle={reservations.length === 0 ? styles.centerContent : styles.list}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
          ListEmptyComponent={<Empty icon="inbox" title="Sin reservas" text="Tus reservas activas aparecerán aquí." />}
          ListFooterComponent={amenities.some((a) => a.requiresPayment) || reservations.some((r) => r.payment) ? (
            <Button title="Historial de pagos" icon="clock" variant="ghost" onPress={() => router.push('/(resident)/amenity-history' as never)} style={{ marginTop: spacing.sm }} />
          ) : undefined}
          renderItem={({ item }) => <ReservationCard r={item} onCancel={() => cancel(item)} onPay={() => openPayment(item.id)} />}
        />
      )}

      {/* Reservation modal */}
      <Modal visible={!!picked} animationType="slide" transparent onRequestClose={closeReserve}>
        <View style={styles.modalBg}>
          <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}>
            <View style={styles.sheetHead}>
              <Text style={styles.sheetTitle}>{picked?.name}</Text>
              <TouchableOpacity onPress={closeReserve} style={styles.sheetClose} accessibilityRole="button" accessibilityLabel="Cerrar"><Feather name="x" size={24} color={colors.gray500} /></TouchableOpacity>
            </View>
            {picked && (
              <ScrollView style={{ flexShrink: 1 }} showsVerticalScrollIndicator={false} scrollEnabled={!dragging}>
                <Text style={styles.label}>¿Qué día?</Text>
                {date ? (
                  <RangeCalendar
                    key={picked.id}
                    single
                    from={ymd(date)}
                    to={ymd(date)}
                    onChange={(d) => pickDate(picked, noon(d))}
                    isOpen={(d) => isOpen(picked, d)}
                    lastDay={plusDays(ymd(new Date()), DAYS_AHEAD - 1)}
                  />
                ) : (
                  <Text style={styles.muted}>No abre en los próximos días.</Text>
                )}

                {date && (
                  <>
                    {mode === 'FULL_DAY' ? null : <Text style={styles.label}>¿A qué hora?</Text>}
                    {slotsLoading ? (
                      <ActivityIndicator color={colors.primary} style={{ marginVertical: spacing.lg }} />
                    ) : slots.length === 0 ? (
                      <Text style={styles.muted}>Ese día ya no hay lugar. Prueba con otro.</Text>
                    ) : mode === 'FULL_DAY' ? (
                      <View style={[styles.fullDay, !slot && styles.fullDayOff]}>
                        <Feather name={slot ? 'sun' : 'x-circle'} size={24} color={slot ? colors.primary : colors.gray500} />
                        <View style={{ flex: 1 }}>
                          <Text style={styles.fullDayTitle}>{slot ? 'Es tuyo todo el día' : 'Ese día ya está reservado'}</Text>
                          <Text style={styles.fullDayText}>{slot ? `De ${slots[0].startTime} a ${slots[0].endTime}` : 'Prueba con otro.'}</Text>
                        </View>
                      </View>
                    ) : mode === 'FREE' ? (
                      <>
                        {slot ? (
                          <Text style={styles.length}>
                            {lengthLabel(slot.startTime, slot.endTime)}
                            {picked.capacity > 1 ? (slot.available === 1 ? ' · Queda 1 lugar' : ` · Quedan ${slot.available} lugares`) : ''}
                          </Text>
                        ) : null}
                        <TimeRangeSlider
                          key={ymd(date)}
                          openTime={picked.openTime}
                          closeTime={picked.closeTime}
                          cells={slots}
                          onChange={setSlot}
                          onDragging={setDragging}
                        />
                      </>
                    ) : (
                      <View style={styles.slotWrap}>
                        {slots.map((s) => {
                          const full = s.available <= 0;
                          const on = slot?.startTime === s.startTime;
                          return (
                            <TouchableOpacity
                              key={s.startTime}
                              style={[styles.slot, full && styles.slotFull, on && styles.slotOn]}
                              disabled={full || booking}
                              onPress={() => { haptic('select'); setSlot(s); }}
                              accessibilityRole="button"
                              accessibilityState={{ selected: on, disabled: full }}
                              accessibilityLabel={`De ${s.startTime} a ${s.endTime}${full ? ', ocupado' : ''}`}
                            >
                              <Text style={[styles.slotTime, full && styles.slotTimeFull, on && { color: colors.white }]}>{s.startTime} a {s.endTime}</Text>
                              {full || picked.capacity > 1 ? (
                                <Text style={[styles.slotCap, on && { color: colors.white }]}>
                                  {full ? 'Ocupado' : s.available === 1 ? 'Queda 1 lugar' : `Quedan ${s.available} lugares`}
                                </Text>
                              ) : null}
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                    )}
                  </>
                )}
              </ScrollView>
            )}
            {picked?.requiresPayment && picked.price ? <Text style={styles.priceNote}>Cuesta <Text style={{ fontWeight: '700', color: colors.text }}>{pesos(picked.price)}</Text>. Te damos los datos para pagar al reservar.</Text> : null}
            {picked ? (
              <Button
                title={slot && date ? `Reservar ${shortDay(date)}, ${mode === 'FULL_DAY' ? 'todo el día' : `${slot.startTime} a ${slot.endTime}`}` : mode === 'BLOCKS' ? 'Elige una hora' : 'Elige otro día'}
                icon={slot ? 'check' : undefined}
                onPress={() => slot && confirm(slot)}
                loading={booking}
                disabled={!slot}
                style={{ marginTop: spacing.md }}
              />
            ) : null}
          </View>
        </View>
      </Modal>
      <Done info={done} onClose={() => setDone(null)} />
    </View>
  );
}

/** Icon + tint from the amenity's name; the category only when the name says nothing. */
function amenityLook(a: Amenity): { icon: any; color: string; bg: string } {
  const look = (t: string): { icon: any; color: string; bg: string } | null => {
    if (/alberca|piscina|pool|jacuzzi/.test(t)) return { icon: 'droplet', color: '#0E7C8A', bg: '#E3F6F8' };
    if (/asador|grill|bbq|parrill/.test(t)) return { icon: 'sun', color: '#C26A05', bg: '#FFF3DF' };
    if (/gym|gimnasio|deporte|cancha|tenis|padel|pádel/.test(t)) return { icon: 'activity', color: '#C2410C', bg: '#FFEDE3' };
    if (/sal[oó]n|evento|fiesta|terraza|roof/.test(t)) return { icon: 'music', color: '#7C3AED', bg: '#F1EBFE' };
    if (/cine|juegos|play|kids|niñ/.test(t)) return { icon: 'film', color: '#BE185D', bg: '#FCE7F3' };
    if (/cowork|estudio|biblioteca|business/.test(t)) return { icon: 'monitor', color: colors.primary, bg: colors.primaryLight };
    return null;
  };
  return look(a.name.toLowerCase()) ?? look((a.category ?? '').toLowerCase()) ?? { icon: 'calendar', color: colors.primary, bg: colors.primaryLight };
}

function AmenityBanner({ amenity, onPress }: { amenity: Amenity; onPress: () => void }) {
  const look = amenityLook(amenity);
  return (
    <TouchableOpacity
      style={styles.banner}
      onPress={onPress}
      activeOpacity={0.85}
      accessibilityRole="button"
      accessibilityLabel={`Reservar ${amenity.name}`}
    >
      <View style={[styles.bannerIcon, { backgroundColor: look.bg }]}><Feather name={look.icon} size={24} color={look.color} /></View>
      <View style={{ flex: 1 }}>
        <Text style={styles.bannerName}>{amenity.name}</Text>
        <Text style={styles.bannerMeta}>De {amenity.openTime} a {amenity.closeTime} · {MODE_TEXT[amenity.bookingMode] ?? MODE_TEXT.BLOCKS}</Text>
        {amenity.requiresPayment && amenity.price ? <Text style={styles.bannerPrice}>{pesos(amenity.price)} por reserva</Text> : null}
      </View>
      <Feather name="chevron-right" size={22} color={colors.gray400} />
    </TouchableOpacity>
  );
}

function ReservationCard({ r, onCancel, onPay }: { r: Reservation; onCancel: () => void; onPay: () => void }) {
  const p = r.payment, st = p ? PAY_STATUS[p.status] : null;
  return (
    <View style={styles.card}>
     <View style={styles.cardRow}>
      <View style={{ flex: 1 }}>
        <Text style={styles.cardName}>{r.amenityName}</Text>
        <Text style={styles.cardMeta}>
          {new Date(`${r.date}T12:00:00`).toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' })} · {hours(r)}
        </Text>
      </View>
      <TouchableOpacity style={styles.cancelBtn} onPress={onCancel}>
        <Text style={styles.cancelText}>Cancelar</Text>
      </TouchableOpacity>
     </View>
      {p && st ? (
        <View style={styles.payLine}>
          <View style={{ alignSelf: 'flex-start' }}><Badge label={`${st.label} · ${pesos(p.amount)}`} color={st.color} bg={st.bg} icon={st.icon} /></View>
          {p.status === 'PENDING' ? (
            <>
              <Text style={styles.payText}>{p.note ? `La administración rechazó tu comprobante: ${p.note}. ` : ''}Paga antes de {p.payBy ? untilText(p.payBy) : 'un día'} o se liberará el espacio.</Text>
              <Button title={p.note ? 'Ver motivo y corregir' : 'Pagar'} icon="credit-card" size="md" onPress={onPay} />
            </>
          ) : (
            <Button title="Ver pago" variant="secondary" size="md" onPress={onPay} />
          )}
        </View>
      ) : null}
    </View>
  );
}

function Empty({ icon, title, text }: { icon: 'calendar' | 'inbox'; title: string; text: string }) {
  return (
    <View style={styles.center}>
      <Feather name={icon} size={48} color={colors.gray400} style={{ marginBottom: spacing.md }} />
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text style={styles.emptyText}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray50 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  centerContent: { flexGrow: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  list: { padding: spacing.md, gap: spacing.sm, paddingBottom: 140 },
  tabs: { flexDirection: 'row', backgroundColor: colors.white, borderBottomWidth: 1, borderBottomColor: colors.gray200 },
  tab: { flex: 1, paddingVertical: 13, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  tabActive: { borderBottomColor: colors.primary },
  tabText: { fontSize: fontSize.base, color: colors.gray500, fontWeight: '500' },
  tabTextActive: { color: colors.primary, fontWeight: '700' },
  banner: {
    backgroundColor: colors.white, borderRadius: radius.md, padding: spacing.md,
    flexDirection: 'row', alignItems: 'center', gap: spacing.md,
    shadowColor: colors.black, shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
  },
  bannerIcon: { width: 48, height: 48, borderRadius: radius.md, backgroundColor: colors.primaryLight, justifyContent: 'center', alignItems: 'center' },
  bannerName: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray900 },
  bannerCat: { fontSize: fontSize.sm, color: colors.primary, marginTop: 1 },
  bannerPrice: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primaryDark, marginTop: 3 },
  priceNote: { fontSize: fontSize.sm + 1, color: colors.gray600, textAlign: 'center', marginTop: spacing.md },
  bannerMeta: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  card: {
    backgroundColor: colors.white, borderRadius: radius.md, padding: spacing.md,
    shadowColor: colors.black, shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
  },
  cardRow: { flexDirection: 'row', alignItems: 'center' },
  payLine: { gap: 10, marginTop: 12 },
  payText: { fontSize: fontSize.sm + 1, color: colors.gray600, lineHeight: 19 },
  cardName: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray900 },
  cardMeta: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 3 },
  cancelBtn: { borderWidth: 1, borderColor: colors.error, borderRadius: radius.sm, paddingVertical: 7, paddingHorizontal: 12 },
  cancelText: { color: colors.error, fontSize: fontSize.sm, fontWeight: '600' },
  emptyTitle: { fontSize: fontSize.lg, fontWeight: '600', color: colors.gray700, marginBottom: spacing.sm },
  emptyText: { fontSize: fontSize.base, color: colors.gray500, textAlign: 'center' },
  muted: { color: colors.gray500, fontSize: fontSize.base, marginVertical: spacing.md },
  // modal
  modalBg: { flex: 1, backgroundColor: 'rgba(15,23,42,0.5)', justifyContent: 'flex-end' },
  sheet: { maxHeight: '92%', backgroundColor: colors.white, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: spacing.lg, paddingBottom: spacing.xxl },
  sheetHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  sheetTitle: { fontSize: 24, fontWeight: '800', color: colors.gray900 },
  sub: { fontSize: fontSize.sm, color: colors.gray500, marginBottom: spacing.md },
  label: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray800, marginBottom: spacing.sm, marginTop: spacing.sm },
  fullDay: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: spacing.md, marginTop: spacing.md, borderRadius: radius.lg, backgroundColor: colors.primaryLight },
  fullDayOff: { backgroundColor: colors.gray100 },
  fullDayTitle: { fontSize: fontSize.md, fontWeight: '700', color: colors.text },
  fullDayText: { fontSize: fontSize.base, color: colors.gray600, marginTop: 2 },
  length: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray700, marginBottom: spacing.sm },
  slotWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  slot: { width: '48.5%', flexGrow: 1, minHeight: 58, borderWidth: 1.5, borderColor: colors.primary, borderRadius: radius.md, paddingVertical: 8, alignItems: 'center', justifyContent: 'center' },
  slotOn: { backgroundColor: colors.primary },
  sheetClose: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: -10 },
  slotFull: { borderColor: colors.gray200, backgroundColor: colors.gray50 },
  slotTime: { fontSize: 16, fontWeight: '700', color: colors.primary },
  slotCap: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  slotTimeFull: { color: colors.gray400 },
});
