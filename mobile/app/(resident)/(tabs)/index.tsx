/**
 * Resident — Inicio
 *
 * One glance at everything that needs attention: how many packages are
 * waiting, active visit passes, plus quick actions and today's
 * building info. Each block links to its full screen.
 */
import { useCallback, useState } from 'react';
import { Alert, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import { firstName, useProfile } from '../../../lib/hooks/useProfile';
import { useModules, type ModuleKey } from '../../../lib/hooks/useModules';
import {
  listAnnouncements,
  listMyPackages,
  listMyVisitPasses,
  listMyHousehold,
  listMyReservations,
  listMyPaymentReceipts,
  listAssemblies,
  deleteMyAccount,
} from '../../../lib/graphql/operations';
import { colors, fonts, fontSize, spacing, statusConfig } from '../../../lib/theme';
import {
  Card,
  EmptyState,
  FadeIn,
  HeroHeader,
  IconBubble,
  IconName,
  ListItem,
  PressableScale,
  SectionHeader,
  useTabBarSpace,
} from '../../../components/ui';
import { AssistantBarSlot } from '../../../components/AssistantButton';
import { pesos, untilText, type ReservationPayment } from '../../../lib/reservationPay';
import { BigAction, More } from '../../../components/flow';
import { DeliveryKeyRequest } from '../../../components/DeliveryKeyRequest';
import { useDeliveryKeys } from '../../../lib/hooks/useDeliveryKeys';
import BuildingOps from '../../../components/BuildingOps';

type Pkg = {
  id: string;
  buildingId: string;
  status: keyof typeof statusConfig;
  createdAt: string;
};
type Announcement = { id: string; title: string; body: string; createdAt: string };

const client = generateClient();

function greeting() {
  const h = new Date().getHours();
  return h < 6 ? 'Buenas noches' : h < 12 ? 'Buenos días' : h < 19 ? 'Buenas tardes' : 'Buenas noches';
}

// Named after what the person wants to do; each opens the task itself, not the section.
const ACTIONS: { icon: IconName; label: string; sub: string; to: string; module?: ModuleKey }[] = [
  { icon: 'user-plus', label: 'Viene una visita', sub: 'Mándale su pase', to: '/(resident)/(tabs)/visit-passes?new=1', module: 'VISITS' },
  { icon: 'calendar', label: 'Reservar', sub: 'Alberca, asador, salón', to: '/(resident)/(tabs)/amenities', module: 'AMENITIES' },
  { icon: 'tool', label: 'Reportar algo', sub: 'Fugas, luz, ruido', to: '/(resident)/community?tab=reports', module: 'COMMUNITY' },
  // Every building has it: without the module only its documents remain.
  { icon: 'users', label: 'Comunidad', sub: 'Avisos y documentos', to: '/(resident)/community' },
];

export default function ResidentHome() {
  const { user, signOut } = useAuth();
  const { profile, reload: reloadProfile } = useProfile();
  const bottom = useTabBarSpace();
  const { has } = useModules();
  const { asking, reload: reloadKeys } = useDeliveryKeys(!!user?.residentId && has('PACKAGES'));
  const actions = ACTIONS.filter((a) => !a.module || has(a.module));

  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState<Pkg[]>([]);
  const [activePasses, setActivePasses] = useState(0);
  // Amenity bookings still to pay, a rejected receipt first
  const [toPay, setToPay] = useState<{ id: string; amenityName: string; payment: ReservationPayment }[]>([]);
  // Fee receipt that was rejected and nothing was sent after it
  const [badReceipt, setBadReceipt] = useState<{ id: string; amount: number; reviewNote?: string | null } | null>(null);
  const [news, setNews] = useState<Announcement | null>(null);

  const [household, setHousehold] = useState<string[]>([]);
  const [assembly, setAssembly] = useState<{ id: string; title: string; status: string; scheduledAt: string } | null>(null);

  const load = useCallback(async () => {
    if (!user?.residentId || !user.buildingId) return;
    if (!profile) reloadProfile();
    const settle = await Promise.allSettled([
      has('PACKAGES') ? client.graphql({ query: listMyPackages, variables: { residentId: user.residentId, limit: 30 } }) : null,
      has('VISITS') ? client.graphql({ query: listMyVisitPasses }) : null,
      has('COMMUNITY') ? client.graphql({ query: listAnnouncements, variables: { buildingId: user.buildingId } }) : null,
      client.graphql({ query: listMyHousehold }),
      has('ASSEMBLIES') ? client.graphql({ query: listAssemblies, variables: { buildingId: user.buildingId } }) : null,
      has('AMENITIES') ? client.graphql({ query: listMyReservations, variables: { residentId: user.residentId } }) : null,
      has('FINANCE') ? client.graphql({ query: listMyPaymentReceipts }) : null,
    ]);
    const [pk, vp, an, hh, asm, rv, rc] = settle.map((r) => (r.status === 'fulfilled' ? (r.value as any)?.data : null));
    if (!has('PACKAGES')) setPending([]);
    if (!has('COMMUNITY')) setNews(null);
    if (!has('ASSEMBLIES')) setAssembly(null);
    if (pk) {
      const items: Pkg[] = pk.listMyPackages.items;
      setPending(
        items
          .filter((x) => x.status === 'RECIBIDO' || x.status === 'NOTIFICADO')
          .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)),
      );
    }
    if (vp) setActivePasses(vp.listMyVisitPasses.items.filter((x: any) => x.state === 'VALID' || x.state === 'NOT_YET').length);
    if (an) setNews(an.listAnnouncements.items?.[0] ?? null);
    if (asm) {
      const list = asm.listAssemblies as { id: string; title: string; status: string; scheduledAt: string }[];
      setAssembly(list.find((x) => x.status === 'ABIERTA') ?? list.find((x) => x.status === 'CONVOCADA') ?? null);
    }
    if (rv) setToPay(rv.listMyReservations.items.filter((x: { payment?: ReservationPayment | null }) => x.payment?.status === 'PENDING').sort((a: { payment: ReservationPayment }, b: { payment: ReservationPayment }) => Number(!!b.payment.note) - Number(!!a.payment.note)));
    if (rc) {
      const [last] = [...rc.listMyPaymentReceipts.items].sort((a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt));
      setBadReceipt(last?.status === 'REJECTED' && Date.now() - +new Date(last.reviewedAt ?? last.createdAt) < 7 * 864e5 ? last : null);
    }
    if (hh) setHousehold(hh.listMyHousehold.map((m: { fullName: string }) => m.fullName));
  }, [user?.residentId, user?.buildingId, profile?.unitId, has('PACKAGES'), has('VISITS'), has('COMMUNITY'), has('ASSEMBLIES'), has('AMENITIES'), has('FINANCE')]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const onRefresh = async () => {
    setRefreshing(true);
    await Promise.all([reloadProfile(), load(), reloadKeys()]);
    setRefreshing(false);
  };

  const confirmSignOut = () =>
    Alert.alert('Cerrar sesión', '¿Quieres salir de tu cuenta?', [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Salir', style: 'destructive', onPress: signOut },
    ]);

  const [deleting, setDeleting] = useState(false);
  const runDelete = async () => {
    setDeleting(true);
    try {
      await client.graphql({ query: deleteMyAccount });
      Alert.alert('Cuenta eliminada', 'Borramos tu acceso a la app. La caseta seguirá recibiendo tus paquetes.', [
        { text: 'Entendido', onPress: signOut },
      ]);
    } catch {
      setDeleting(false);
      Alert.alert('No se pudo eliminar', 'Revisa tu conexión e inténtalo de nuevo.');
    }
  };
  const confirmDelete = () =>
    Alert.alert(
      'Eliminar mi cuenta',
      'Se borra tu acceso a la app, tu correo, las notificaciones y las personas de tu hogar. Tu nombre y departamento siguen en el padrón del condominio para que la caseta reciba tus paquetes. Esto no se puede deshacer.',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Continuar',
          style: 'destructive',
          onPress: () =>
            Alert.alert('¿Seguro?', 'Tu cuenta se eliminará ahora.', [
              { text: 'Cancelar', style: 'cancel' },
              { text: 'Eliminar', style: 'destructive', onPress: runDelete },
            ]),
        },
      ],
    );

  if (!user?.residentId) {
    return (
      <View style={[styles.flex, { justifyContent: 'center' }]}>
        <EmptyState
          icon="link"
          title="Tu cuenta no está vinculada"
          text="Pide a la administración que vincule tu cuenta con tu departamento."
          action="Cerrar sesión"
          onAction={confirmSignOut}
        />
      </View>
    );
  }

  const unitLine = [[profile?.towerName, profile?.unitNumber].filter(Boolean).join(' '), profile?.buildingName].filter(Boolean).join('\n');
  // Each button also carries its own status, so there is no separate row of numbers to interpret.
  const subOf = (a: (typeof ACTIONS)[number]) => {
    if (a.module === 'VISITS' && activePasses > 0) return activePasses === 1 ? 'Tienes 1 pase activo' : `Tienes ${activePasses} pases activos`;
    if (a.label === 'Comunidad' && !has('COMMUNITY')) return 'Documentos del edificio';
    return a.sub;
  };

  return (
    <View style={styles.flex}>
      <StatusBar style="dark" />
      <ScrollView
        contentContainerStyle={{ paddingBottom: bottom }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} progressViewOffset={40} />}
        showsVerticalScrollIndicator={false}
      >
        <HeroHeader
          eyebrow={greeting()}
          title={profile?.fullName ? firstName(profile.fullName) : 'Bienvenido'}
          subtitle={unitLine || undefined}
        >
        </HeroHeader>

        <View style={styles.body}>
          {/* First and with a fixed place: what loads later never pushes it */}
          <AssistantBarSlot />

          {/* Someone is standing at the caseta: goes before anything else */}
          {asking.map((k) => <FadeIn key={k.id} style={{ marginTop: spacing.md }}><DeliveryKeyRequest request={k} /></FadeIn>)}

          {/* Packages waiting: only how many; the codes live in Paquetes. Nothing when there are none. */}
          {pending.length > 0 ? (
            <FadeIn>
              <PressableScale
                style={styles.pickup}
                onPress={() =>
                  pending.length === 1
                    ? router.push(`/(resident)/${pending[0].id}?buildingId=${pending[0].buildingId}`)
                    : router.navigate('/(resident)/(tabs)/packages')
                }
                accessibilityRole="button"
                accessibilityLabel={pending.length === 1 ? 'Tienes un paquete en caseta' : `Tienes ${pending.length} paquetes en caseta`}
              >
                <Feather name="package" size={24} color={colors.white} />
                <Text style={styles.pickupTitle}>
                  {pending.length === 1 ? 'Tienes un paquete en caseta' : `Tienes ${pending.length} paquetes en caseta`}
                </Text>
                <Feather name="chevron-right" size={20} color={colors.white} />
              </PressableScale>
            </FadeIn>
          ) : null}

          {badReceipt ? (
            <FadeIn style={{ marginTop: spacing.md }}>
              <Card padded={false}>
                <ListItem
                  icon="alert-circle"
                  iconColor="#B42318"
                  iconBg={colors.errorLight}
                  title={`Rechazaron tu pago de ${pesos(badReceipt.amount)}`}
                  subtitle={`${badReceipt.reviewNote ? `${badReceipt.reviewNote}. ` : ''}Toca para ver el detalle`}
                  onPress={() => router.push({ pathname: '/(resident)/payment-receipt', params: { id: badReceipt.id } } as never)}
                />
              </Card>
            </FadeIn>
          ) : null}

          {/* A booking that will be lost if it isn't paid */}
          {toPay.map((x) => (
            <FadeIn key={x.id} style={{ marginTop: spacing.md }}>
              <Card padded={false}>
                <ListItem
                  icon={x.payment.note ? 'alert-circle' : 'credit-card'}
                  iconColor={x.payment.note ? '#B42318' : colors.warning}
                  iconBg={x.payment.note ? colors.errorLight : colors.warningLight}
                  title={x.payment.note ? `Rechazaron tu pago: ${x.amenityName}` : `Falta pagar: ${x.amenityName}`}
                  subtitle={`${x.payment.note ? `${x.payment.note}. Corrígelo` : `${pesos(x.payment.amount)}. Paga`} antes de ${x.payment.payBy ? untilText(x.payment.payBy) : 'un día'}`}
                  onPress={() => router.push({ pathname: '/(resident)/amenity-payment', params: { id: x.id } } as never)}
                />
              </Card>
            </FadeIn>
          ))}

          {/* What do you need? */}
          {actions.length ? (
            <View style={styles.actions}>
              {actions.map((a) => (
                <View key={a.label} style={styles.actionCell}>
                  <BigAction compact icon={a.icon} title={a.label} sub={subOf(a)} onPress={() => router.navigate(a.to as any)} />
                </View>
              ))}
            </View>
          ) : null}

          {/* Assembly — open vote or upcoming convocation */}
          {assembly ? (
            <>
              <SectionHeader title={assembly.status === 'ABIERTA' ? 'Votación abierta' : 'Asamblea convocada'} />
              <FadeIn>
                <Card padded={false}>
                  <ListItem
                    icon="check-square"
                    iconColor={assembly.status === 'ABIERTA' ? colors.success : colors.primary}
                    iconBg={assembly.status === 'ABIERTA' ? colors.successLight : colors.primaryLight}
                    title={assembly.title}
                    subtitle={
                      assembly.status === 'ABIERTA'
                        ? 'Ya puedes votar desde la app'
                        : new Date(assembly.scheduledAt).toLocaleString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' })
                    }
                    onPress={() => router.navigate({ pathname: '/(resident)/assembly', params: { id: assembly.id } })}
                    accessibilityLabel={`Asamblea: ${assembly.title}`}
                  />
                </Card>
              </FadeIn>
            </>
          ) : null}

          {/* Household — people who also receive packages here */}
          <SectionHeader title="Mi hogar" />
          <FadeIn>
            <Card padded={false}>
              <ListItem
                icon="users"
                iconColor="#0E7490"
                iconBg="#E0F5F9"
                title={household.length ? `${household.length} persona${household.length === 1 ? '' : 's'} vive${household.length === 1 ? '' : 'n'} contigo` : 'Agrega a quienes viven contigo'}
                subtitle={household.length ? household.join(', ') : 'Así reconocemos sus paquetes y te avisamos a ti'}
                onPress={() => router.navigate('/(resident)/household')}
                accessibilityLabel="Mi hogar: personas que viven contigo"
              />
            </Card>
          </FadeIn>

          {/* Latest announcement */}
          {news ? (
            <>
              <SectionHeader title="Último aviso" action="Ver todos" onAction={() => router.navigate('/(resident)/community')} />
              <FadeIn>
                <Card>
                  <View style={styles.newsHead}>
                    <IconBubble icon="volume-2" size={36} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.newsTitle} numberOfLines={2}>{news.title}</Text>
                      <Text style={styles.newsDate}>
                        {new Date(news.createdAt).toLocaleDateString('es-MX', { day: 'numeric', month: 'long' })}
                      </Text>
                    </View>
                  </View>
                  <Text style={styles.newsBody} numberOfLines={3}>{news.body}</Text>
                </Card>
              </FadeIn>
            </>
          ) : null}

          {/* Building today */}
          {user.buildingId ? <BuildingOps buildingId={user.buildingId} /> : null}

          {/* Account: rarely needed, out of the way */}
          <View style={{ marginTop: spacing.lg }}>
            <More title="Mi cuenta">
              <ListItem icon="log-out" title="Cerrar sesión" onPress={confirmSignOut} accessibilityLabel="Cerrar sesión" />
              <ListItem
                icon="trash-2"
                iconColor={colors.error}
                iconBg={colors.errorLight}
                title={deleting ? 'Eliminando…' : 'Eliminar mi cuenta'}
                subtitle="Borra tu acceso y tus datos de la app"
                onPress={deleting ? undefined : confirmDelete}
                accessibilityLabel="Eliminar mi cuenta"
              />
            </More>
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  body: { paddingHorizontal: spacing.md },

  pickup: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: spacing.md, borderRadius: 22, paddingVertical: 18, paddingHorizontal: 18, backgroundColor: colors.primary },
  pickupTitle: { flex: 1, fontFamily: fonts.displayBold, fontSize: 17, color: colors.white },

  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: spacing.md },
  actionCell: { width: '48%', flexGrow: 1 },

  newsHead: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  newsTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  newsDate: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2 },
  newsBody: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 10, lineHeight: 20 },
});
