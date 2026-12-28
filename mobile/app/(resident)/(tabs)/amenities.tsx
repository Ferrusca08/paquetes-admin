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
import { useFocusEffect } from 'expo-router';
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
import { Button, PageHeader, Segmented, haptic } from '../../../components/ui';
import { Done, type DoneInfo } from '../../../components/flow';
import { colors, spacing, fontSize, radius } from '../../../lib/theme';

type Amenity = {
  id: string;
  name: string;
  category?: string;
  description?: string;
  capacity: number;
  slotMinutes: number;
  openTime: string;
  closeTime: string;
  days: number[];
  status: 'ACTIVE' | 'OUT_OF_SERVICE';
};
type Slot = { startTime: string; endTime: string; available: number };
type Reservation = {
  id: string;
  amenityName: string;
  date: string;
  startTime: string;
  endTime: string;
};

const client = generateClient();
const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const DAY = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const cap1 = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const longDay = (d: Date) => cap1(d.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' }));
const shortDay = (d: Date) => (ymd(d) === ymd(new Date()) ? 'hoy' : d.toLocaleDateString('es-MX', { weekday: 'long' }));
const MON = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

export default function AmenitiesScreen() {
  const { user } = useAuth();
  const [tab, setTab] = useState<'available' | 'active'>('available');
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
    const first = upcomingDates(a)[0];
    if (first) pickDate(a, first);
    else setDate(null);
  };
  const closeReserve = () => setPicked(null);

  const upcomingDates = (a: Amenity): Date[] => {
    const out: Date[] = [];
    const base = new Date();
    for (let i = 0; i < 21 && out.length < 14; i++) {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      if (a.days.includes(d.getDay())) out.push(d);
    }
    return out;
  };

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
      if (mine === asked.current) setSlots((r as { data: { getAmenityAvailability: Slot[] } }).data.getAmenityAvailability);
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
      await client.graphql({
        query: createReservation,
        variables: {
          input: {
            buildingId: user!.buildingId,
            amenityId: picked.id,
            residentId: user!.residentId,
            date: ymd(date),
            startTime: slot.startTime,
          },
        },
      });
      closeReserve();
      await load();
      setTab('active');
      setDone({
        title: `${picked.name}, reservado`,
        text: `${longDay(date)}, de ${slot.startTime} a ${slot.endTime}. Lo ves en Mis reservas.`,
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

  const cancel = (r: Reservation) => {
    Alert.alert('Cancelar reserva', `¿Cancelar ${r.amenityName} del ${longDay(new Date(`${r.date}T12:00:00`)).toLowerCase()} a las ${r.startTime}?`, [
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
          renderItem={({ item }) => <ReservationCard r={item} onCancel={() => cancel(item)} />}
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
              <ScrollView style={{ maxHeight: 460 }}>
                <Text style={styles.label}>¿Qué día?</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: spacing.md }}>
                  {upcomingDates(picked).map((d) => {
                    const sel = date && ymd(d) === ymd(date);
                    return (
                      <TouchableOpacity key={ymd(d)} style={[styles.dateChip, sel && styles.dateChipSel]} onPress={() => pickDate(picked, d)}>
                        <Text style={[styles.dateDow, sel && styles.dateTextSel]}>{DAY[d.getDay()]}</Text>
                        <Text style={[styles.dateNum, sel && styles.dateTextSel]}>{d.getDate()}</Text>
                        <Text style={[styles.dateMon, sel && styles.dateTextSel]}>{MON[d.getMonth()]}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>

                {date && (
                  <>
                    <Text style={styles.label}>¿A qué hora?</Text>
                    {slotsLoading ? (
                      <ActivityIndicator color={colors.primary} style={{ marginVertical: spacing.lg }} />
                    ) : slots.length === 0 ? (
                      <Text style={styles.muted}>Ese día ya no hay lugar. Prueba con otro.</Text>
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
            {picked ? (
              <Button
                title={slot && date ? `Reservar ${shortDay(date)}, ${slot.startTime} a ${slot.endTime}` : 'Elige una hora'}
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
        <Text style={styles.bannerMeta}>De {amenity.openTime} a {amenity.closeTime}</Text>
      </View>
      <Feather name="chevron-right" size={22} color={colors.gray400} />
    </TouchableOpacity>
  );
}

function ReservationCard({ r, onCancel }: { r: Reservation; onCancel: () => void }) {
  return (
    <View style={styles.card}>
      <View style={{ flex: 1 }}>
        <Text style={styles.cardName}>{r.amenityName}</Text>
        <Text style={styles.cardMeta}>
          {new Date(`${r.date}T12:00:00`).toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long' })} · {r.startTime}–{r.endTime}
        </Text>
      </View>
      <TouchableOpacity style={styles.cancelBtn} onPress={onCancel}>
        <Text style={styles.cancelText}>Cancelar</Text>
      </TouchableOpacity>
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
  bannerMeta: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  card: {
    backgroundColor: colors.white, borderRadius: radius.md, padding: spacing.md,
    flexDirection: 'row', alignItems: 'center',
    shadowColor: colors.black, shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.05, shadowRadius: 4, elevation: 2,
  },
  cardName: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray900 },
  cardMeta: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 3 },
  cancelBtn: { borderWidth: 1, borderColor: colors.error, borderRadius: radius.sm, paddingVertical: 7, paddingHorizontal: 12 },
  cancelText: { color: colors.error, fontSize: fontSize.sm, fontWeight: '600' },
  emptyTitle: { fontSize: fontSize.lg, fontWeight: '600', color: colors.gray700, marginBottom: spacing.sm },
  emptyText: { fontSize: fontSize.base, color: colors.gray500, textAlign: 'center' },
  muted: { color: colors.gray500, fontSize: fontSize.base, marginVertical: spacing.md },
  // modal
  modalBg: { flex: 1, backgroundColor: 'rgba(15,23,42,0.5)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: colors.white, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: spacing.lg, paddingBottom: spacing.xxl },
  sheetHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  sheetTitle: { fontSize: 24, fontWeight: '800', color: colors.gray900 },
  sub: { fontSize: fontSize.sm, color: colors.gray500, marginBottom: spacing.md },
  label: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray800, marginBottom: spacing.sm, marginTop: spacing.sm },
  dateChip: { width: 60, paddingVertical: 10, borderRadius: radius.md, borderWidth: 1, borderColor: colors.gray200, alignItems: 'center', marginRight: 8, backgroundColor: colors.white },
  dateChipSel: { backgroundColor: colors.primary, borderColor: colors.primary },
  dateDow: { fontSize: fontSize.xs, color: colors.gray500, fontWeight: '600' },
  dateNum: { fontSize: fontSize.lg, fontWeight: '800', color: colors.gray900 },
  dateMon: { fontSize: fontSize.xs, color: colors.gray500 },
  dateTextSel: { color: colors.white },
  slotWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  slot: { width: '48.5%', flexGrow: 1, minHeight: 58, borderWidth: 1.5, borderColor: colors.primary, borderRadius: radius.md, paddingVertical: 8, alignItems: 'center', justifyContent: 'center' },
  slotOn: { backgroundColor: colors.primary },
  sheetClose: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: -10 },
  slotFull: { borderColor: colors.gray200, backgroundColor: colors.gray50 },
  slotTime: { fontSize: 16, fontWeight: '700', color: colors.primary },
  slotCap: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 2 },
  slotTimeFull: { color: colors.gray400 },
});
