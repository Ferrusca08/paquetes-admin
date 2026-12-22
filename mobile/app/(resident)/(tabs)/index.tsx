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
import { colors, fonts, fontSize, radius, spacing, statusConfig } from '../../../lib/theme';
import {
  Card,
  EmptyState,
  FadeIn,
  GlassStat,
  HeroHeader,
  IconBubble,
  IconButton,
  IconName,
  ListItem,
  PressableScale,
  SectionHeader,
  Skeleton,
  useTabBarSpace,
} from '../../../components/ui';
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

const ACTIONS: { icon: IconName; label: string; to: string; color: string; bg: string; module: ModuleKey }[] = [
  { icon: 'user-plus', label: 'Pase de\nvisita', to: '/(resident)/(tabs)/visit-passes', color: colors.primary, bg: colors.primaryLight, module: 'VISITS' },
  { icon: 'calendar', label: 'Reservar\namenidad', to: '/(resident)/(tabs)/amenities', color: '#7C3AED', bg: '#F1EBFE', module: 'AMENITIES' },
  { icon: 'alert-triangle', label: 'Reportar\nincidencia', to: '/(resident)/(tabs)/community', color: colors.warning, bg: colors.warningLight, module: 'COMMUNITY' },
  { icon: 'credit-card', label: 'Pagar\ncuota', to: '/(resident)/finance', color: colors.success, bg: colors.successLight, module: 'FINANCE' },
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

  const unitLine = [profile?.towerName, profile?.unitNumber ? `Depto ${profile.unitNumber}` : null, profile?.buildingName]
    .filter(Boolean)
    .join(' · ');
  const owes = balance != null && balance > 0;

  return (
    <View style={styles.flex}>
      <StatusBar style="light" />
      <ScrollView
        contentContainerStyle={{ paddingBottom: bottom }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.white} progressViewOffset={40} />}
        showsVerticalScrollIndicator={false}
      >
        <HeroHeader
          eyebrow={greeting()}
          title={profile?.fullName ? firstName(profile.fullName) : 'Bienvenido'}
          subtitle={unitLine || undefined}
          right={<IconButton icon="log-out" label="Cerrar sesión" tone="glass" onPress={confirmSignOut} />}
        >
          {has('PACKAGES') || has('VISITS') || has('FINANCE') ? (
            <View style={styles.stats}>
              {has('PACKAGES') ? <GlassStat icon="package" value={loading ? '–' : pending.length} label="Por recoger" onPress={() => router.navigate('/(resident)/(tabs)/packages')} /> : null}
              {has('VISITS') ? <GlassStat icon="user-check" value={loading ? '–' : activePasses} label="Pases activos" onPress={() => router.navigate('/(resident)/(tabs)/visit-passes')} /> : null}
              {has('FINANCE') ? (
                <GlassStat
                  icon="credit-card"
                  value={balance == null ? '–' : owes ? money(balance) : 'Al día'}
                  label={owes ? 'Por pagar' : 'Mantenimiento'}
                  onPress={() => router.navigate('/(resident)/finance')}
                />
              ) : null}
            </View>
          ) : null}
        </HeroHeader>

        <View style={styles.body}>
          {/* Packages to pick up */}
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
                accessibilityLabel={`Código de retiro ${pending[0].pickupCode.split('').join(' ')}`}
              >
                <View style={{ flex: 1 }}>
                  <Text style={styles.pickupKicker}>
                    {pending.length === 1 ? 'Tienes un paquete esperando' : `Tienes ${pending.length} paquetes esperando`}
                  </Text>
                  <Text style={styles.pickupMeta}>
                    {pending[0].carrier ?? 'Paquete'} · {ago(pending[0].createdAt)}
                  </Text>
                  <Text style={styles.pickupHint}>Muestra este código en recepción</Text>
                </View>
                <View style={styles.codeBox}>
                  <Text style={styles.codeLabel}>CÓDIGO</Text>
                  <Text style={styles.code}>{pending[0].pickupCode}</Text>
                </View>
              </PressableScale>
            </FadeIn>
          ) : null}

          {/* Assistant */}
          {has('ASSISTANT') ? <FadeIn>
            <PressableScale
              style={styles.assistant}
              onPress={() => router.push('/(resident)/assistant')}
              accessibilityRole="button"
              accessibilityLabel="Pregúntale al asistente"
            >
              <View style={styles.assistantIcon}>
                <Feather name="message-circle" size={22} color={colors.white} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.assistantTitle}>Pregúntale al asistente</Text>
                <Text style={styles.assistantText}>Reglamento, saldo, paquetes, reservas y pases</Text>
              </View>
              <Feather name="chevron-right" size={20} color={colors.accent} />
            </PressableScale>
          </FadeIn> : null}

          {/* Quick actions */}
          {actions.length ? <SectionHeader title="Accesos rápidos" /> : null}
          {actions.length ? <View style={styles.actions}>
            {actions.map((a, i) => (
              <FadeIn key={a.label} index={i} style={{ flex: 1 }}>
                <PressableScale
                  style={styles.action}
                  onPress={() => router.navigate(a.to as any)}
                  accessibilityRole="button"
                  accessibilityLabel={a.label.replace('\n', ' ')}
                >
                  <IconBubble icon={a.icon} color={a.color} bg={a.bg} size={44} />
                  <Text style={styles.actionText}>{a.label}</Text>
                </PressableScale>
              </FadeIn>
            ))}
          </View> : null}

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

          {/* More packages */}
          {pending.length > 1 ? (
            <>
              <SectionHeader title="Paquetes por recoger" action="Ver todos" onAction={() => router.navigate('/(resident)/(tabs)/packages')} />
              <View style={{ gap: spacing.sm }}>
                {pending.slice(1, 4).map((p, i) => (
                  <FadeIn key={p.id} index={i}>
                    <ListItem
                      icon="package"
                      title={p.carrier ?? 'Paquete'}
                      subtitle={`${ago(p.createdAt)} · Código ${p.pickupCode}`}
                      onPress={() => router.push(`/(resident)/${p.id}?buildingId=${p.buildingId}`)}
                    />
                  </FadeIn>
                ))}
              </View>
            </>
          ) : null}

          {/* Building today */}
          {user.buildingId ? <BuildingOps buildingId={user.buildingId} /> : null}

          {/* Account */}
          <SectionHeader title="Mi cuenta" />
          <Card padded={false}>
            <ListItem
              icon="log-out"
              title="Cerrar sesión"
              onPress={confirmSignOut}
              accessibilityLabel="Cerrar sesión"
            />
            <ListItem
              icon="trash-2"
              iconColor={colors.error}
              iconBg={colors.errorLight}
              title={deleting ? 'Eliminando…' : 'Eliminar mi cuenta'}
              subtitle="Borra tu acceso y tus datos de la app"
              onPress={deleting ? undefined : confirmDelete}
              accessibilityLabel="Eliminar mi cuenta"
            />
          </Card>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  body: { paddingHorizontal: spacing.md },
  stats: { flexDirection: 'row', gap: 10, marginTop: spacing.lg },

  pickup: {
    marginTop: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: spacing.md,
    borderWidth: 1.5,
    borderColor: colors.primaryLight,
  },
  pickupKicker: { fontFamily: fonts.displayBold, fontSize: fontSize.base, color: colors.text },
  pickupMeta: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 4 },
  pickupHint: { fontSize: fontSize.xs, color: colors.primary, fontWeight: '600', marginTop: 8 },
  codeBox: { backgroundColor: colors.ink, borderRadius: 16, paddingVertical: 10, paddingHorizontal: 14, alignItems: 'center' },
  codeLabel: { fontSize: 10, fontWeight: '800', color: colors.accent, letterSpacing: 1.5 },
  code: { fontFamily: fonts.display, fontSize: 24, color: colors.white, letterSpacing: 3, marginTop: 2 },

  assistant: {
    marginTop: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.ink,
    borderRadius: radius.lg,
    padding: spacing.md,
  },
  assistantIcon: { width: 44, height: 44, borderRadius: 14, backgroundColor: colors.inkSoft, alignItems: 'center', justifyContent: 'center' },
  assistantTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.base, color: colors.white },
  assistantText: { fontSize: fontSize.sm, color: 'rgba(255,255,255,0.72)', marginTop: 2 },

  actions: { flexDirection: 'row', gap: 10 },
  action: {
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    paddingVertical: 14,
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: colors.gray100,
    minHeight: 104,
  },
  actionText: { fontSize: 12, fontWeight: '600', color: colors.gray700, textAlign: 'center', lineHeight: 15 },

  newsHead: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  newsTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.text },
  newsDate: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2 },
  newsBody: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 10, lineHeight: 20 },
});
