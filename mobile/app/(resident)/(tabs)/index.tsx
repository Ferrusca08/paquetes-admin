/**
 * Resident — Inicio
 *
 * One glance at everything that needs attention: packages to pick up (with the
 * pickup code), active visit passes, balance, plus quick actions and today's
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
  getUnitBalance,
  listAnnouncements,
  listMyPackages,
  listMyVisitPasses,
  listMyHousehold,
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
  Skeleton,
  useTabBarSpace,
} from '../../../components/ui';
import { BigAction, More } from '../../../components/flow';
import BuildingOps from '../../../components/BuildingOps';

type Pkg = {
  id: string;
  buildingId: string;
  status: keyof typeof statusConfig;
  carrier?: string;
  pickupCode: string;
  createdAt: string;
};
type Announcement = { id: string; title: string; body: string; createdAt: string };

const client = generateClient();
const money = (n: number) => `$${Math.abs(n).toLocaleString('es-MX', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

function greeting() {
  const h = new Date().getHours();
  return h < 6 ? 'Buenas noches' : h < 12 ? 'Buenos días' : h < 19 ? 'Buenas tardes' : 'Buenas noches';
}
function ago(iso: string) {
  const d = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  return d <= 0 ? 'Llegó hoy' : d === 1 ? 'Llegó ayer' : `Hace ${d} días`;
}

// Named after what the person wants to do; each opens the task itself, not the section.
const ACTIONS: { icon: IconName; label: string; sub: string; to: string; module: ModuleKey }[] = [
  { icon: 'user-plus', label: 'Viene una visita', sub: 'Mándale su pase', to: '/(resident)/(tabs)/visit-passes?new=1', module: 'VISITS' },
  { icon: 'calendar', label: 'Reservar', sub: 'Alberca, asador, salón', to: '/(resident)/(tabs)/amenities', module: 'AMENITIES' },
  { icon: 'tool', label: 'Reportar algo', sub: 'Fugas, luz, ruido', to: '/(resident)/(tabs)/community?tab=reports', module: 'COMMUNITY' },
  { icon: 'credit-card', label: 'Pagar cuota', sub: 'Datos y comprobante', to: '/(resident)/finance', module: 'FINANCE' },
];

export default function ResidentHome() {
  const { user, signOut } = useAuth();
  const { profile, reload: reloadProfile } = useProfile();
  const bottom = useTabBarSpace();
  const { has } = useModules();
  const actions = ACTIONS.filter((a) => has(a.module));

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState<Pkg[]>([]);
  const [activePasses, setActivePasses] = useState(0);
  const [balance, setBalance] = useState<number | null>(null);
  const [news, setNews] = useState<Announcement | null>(null);

  const [household, setHousehold] = useState<string[]>([]);
  const [assembly, setAssembly] = useState<{ id: string; title: string; status: string; scheduledAt: string } | null>(null);

  const load = useCallback(async () => {
    if (!user?.residentId || !user.buildingId) return;
    const p = profile ?? (await reloadProfile());
    const settle = await Promise.allSettled([
      has('PACKAGES') ? client.graphql({ query: listMyPackages, variables: { residentId: user.residentId, limit: 30 } }) : null,
      has('VISITS') ? client.graphql({ query: listMyVisitPasses }) : null,
      has('COMMUNITY') ? client.graphql({ query: listAnnouncements, variables: { buildingId: user.buildingId } }) : null,
      client.graphql({ query: listMyHousehold }),
      has('ASSEMBLIES') ? client.graphql({ query: listAssemblies, variables: { buildingId: user.buildingId } }) : null,
      p?.unitId && has('FINANCE')
        ? client.graphql({ query: getUnitBalance, variables: { buildingId: user.buildingId, unitId: p.unitId } })
        : Promise.resolve(null),
    ]);
    const [pk, vp, an, hh, asm, bal] = settle.map((r) => (r.status === 'fulfilled' ? (r.value as any)?.data : null));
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
    if (hh) setHousehold(hh.listMyHousehold.map((m: { fullName: string }) => m.fullName));
    setBalance(bal?.getUnitBalance ? bal.getUnitBalance.balance : null);
  }, [user?.residentId, user?.buildingId, profile?.unitId, has('PACKAGES'), has('VISITS'), has('COMMUNITY'), has('ASSEMBLIES'), has('FINANCE')]);

  useFocusEffect(
    useCallback(() => {
      load().finally(() => setLoading(false));
    }, [load]),
  );

  const onRefresh = async () => {
    setRefreshing(true);
    await Promise.all([reloadProfile(), load()]);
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
    if (a.module === 'FINANCE' && balance != null) return balance > 0 ? `Debes ${money(balance)}` : 'Estás al día';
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
          {/* Packages to pick up: the code is what they came for */}
          {loading ? (
            <Card style={{ marginTop: spacing.md, gap: 10 }}>
              <Skeleton width="50%" height={16} />
              <Skeleton width="80%" height={44} radius={12} />
            </Card>
          ) : pending.length > 0 ? (
            <FadeIn>
              <PressableScale
                style={styles.pickup}
                onPress={() => router.push(`/(resident)/${pending[0].id}?buildingId=${pending[0].buildingId}`)}
                accessibilityRole="button"
                accessibilityLabel={`Tienes un paquete en caseta. Código ${pending[0].pickupCode.split('').join(' ')}`}
              >
                <View style={styles.pickupHead}>
                  <Feather name="package" size={22} color={colors.white} />
                  <Text style={styles.pickupKicker}>
                    {pending.length === 1 ? 'Tienes un paquete en caseta' : `Tienes ${pending.length} paquetes en caseta`}
                  </Text>
                </View>
                <Text style={styles.code} adjustsFontSizeToFit numberOfLines={1}>{pending[0].pickupCode}</Text>
                <Text style={styles.pickupMeta}>
                  Di este código para recogerlo{'\n'}{pending[0].carrier ?? 'Paquete'} · {ago(pending[0].createdAt)}
                </Text>
              </PressableScale>
              {pending.length > 1 ? (
                <View style={{ gap: spacing.sm, marginTop: spacing.sm }}>
                  {pending.slice(1, 4).map((p) => (
                    <ListItem
                      key={p.id}
                      icon="package"
                      title={`Código ${p.pickupCode}`}
                      subtitle={`${p.carrier ?? 'Paquete'} · ${ago(p.createdAt)}`}
                      onPress={() => router.push(`/(resident)/${p.id}?buildingId=${p.buildingId}`)}
                    />
                  ))}
                </View>
              ) : null}
            </FadeIn>
          ) : null}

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

          {/* Assistant */}
          {has('ASSISTANT') ? (
            <View style={{ marginTop: 10 }}>
              <BigAction icon="message-circle" title="¿Tienes una duda?" sub="Pregúntale al asistente del edificio" onPress={() => router.push('/(resident)/assistant')} />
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
              <SectionHeader title="Último aviso" action="Ver todos" onAction={() => router.navigate('/(resident)/(tabs)/community')} />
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

  pickup: { marginTop: spacing.md, borderRadius: 28, padding: 20, backgroundColor: colors.primary, alignItems: 'center' },
  pickupHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  pickupKicker: { fontFamily: fonts.displayBold, fontSize: 17, color: colors.white },
  pickupMeta: { fontSize: fontSize.base, lineHeight: 21, color: 'rgba(255,255,255,0.92)', textAlign: 'center' },
  code: { fontFamily: fonts.display, fontSize: 58, lineHeight: 72, color: colors.white, letterSpacing: 6, marginVertical: 4 },

  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: spacing.md },
  actionCell: { width: '48%', flexGrow: 1 },

  newsHead: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  newsTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  newsDate: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2 },
  newsBody: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 10, lineHeight: 20 },
});
