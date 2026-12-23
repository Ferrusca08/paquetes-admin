/**
 * Administración — Más: announcements, caseta mode, building switch and account.
 */
import { useCallback, useEffect, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, Alert, TextInput, RefreshControl } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useModules, MODULE_NAMES } from '../../../lib/hooks/useModules';
import { adminCreateAnnouncement, adminDeleteAnnouncement, adminListAnnouncements } from '../../../lib/graphql/admin';
import { useAuth } from '../../../lib/hooks/useAuth';
import { supportUnread } from '../../../lib/support';
import { colors, spacing, fontSize, radius } from '../../../lib/theme';
import { Badge, Button, Card, EmptyState, ListItem, PageHeader, SectionHeader, haptic, useTabBarSpace } from '../../../components/ui';
import { BuildingGate, BuildingSwitcher, Sheet, adminClient, errMsg, shortDate, useAdminBuilding } from '../../../components/admin/kit';

type Announcement = { id: string; title: string; body: string; createdAt: string };

export default function AdminMore() {
  return (
    <BuildingGate>
      <More />
    </BuildingGate>
  );
}

function More() {
  const { buildingId, building, buildings } = useAdminBuilding();
  const { user, signOut } = useAuth();
  const params = useLocalSearchParams<{ compose?: string }>();
  const bottom = useTabBarSpace();
  const { has, modules } = useModules();
  const com = has('COMMUNITY');
  const [items, setItems] = useState<Announcement[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [compose, setCompose] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [posting, setPosting] = useState(false);

  useEffect(() => {
    if (params.compose) {
      setCompose(true);
      router.setParams({ compose: undefined });
    }
  }, [params.compose]);

  const load = useCallback(async () => {
    if (!buildingId) return;
    if (!com) return setItems([]);
    try {
      const r = (await adminClient.graphql({ query: adminListAnnouncements, variables: { buildingId } })) as { data: { listAnnouncements: { items: Announcement[] } } };
      setItems([...r.data.listAnnouncements.items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch {
      setItems((prev) => prev ?? []);
    }
  }, [buildingId, com]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  // Replies from UrbantIA the admin hasn't opened yet.
  const [unread, setUnread] = useState(0);
  useFocusEffect(useCallback(() => {
    if (buildingId) supportUnread(buildingId).then(setUnread).catch(() => {});
  }, [buildingId]));

  const post = async () => {
    if (!buildingId || !title.trim() || !body.trim()) return;
    setPosting(true);
    try {
      const r = (await adminClient.graphql({
        query: adminCreateAnnouncement,
        variables: { input: { buildingId, title: title.trim(), body: body.trim() } },
      })) as { data: { createAnnouncement: Announcement } };
      haptic('success');
      setItems((list) => [r.data.createAnnouncement, ...(list ?? [])]);
      setTitle('');
      setBody('');
      setCompose(false);
    } catch (e) {
      haptic('error');
      Alert.alert('No se pudo publicar', errMsg(e));
    } finally {
      setPosting(false);
    }
  };

  const remove = (a: Announcement) =>
    Alert.alert('Borrar aviso', `"${a.title}" dejará de verse en la app de los residentes.`, [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: 'Borrar',
        style: 'destructive',
        onPress: async () => {
          try {
            await adminClient.graphql({ query: adminDeleteAnnouncement, variables: { buildingId, announcementId: a.id } });
            setItems((list) => list?.filter((x) => x.id !== a.id) ?? list);
          } catch (e) {
            Alert.alert('No se pudo borrar', errMsg(e));
          }
        },
      },
    ]);

  const confirmSignOut = () =>
    Alert.alert('Cerrar sesión', '¿Quieres salir de tu cuenta?', [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Salir', style: 'destructive', onPress: signOut },
    ]);

  return (
    <View style={styles.flex}>
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: bottom, gap: spacing.sm }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} tintColor={colors.primary} />}
        showsVerticalScrollIndicator={false}
      >
        <PageHeader title="Más" subtitle={user?.email} flush />

        <SectionHeader title="Edificio" />
        <Card>
          <Text style={styles.bName}>{building?.name ?? 'Edificio'}</Text>
          {building?.address ? <Text style={styles.muted}>{building.address}</Text> : null}
          {modules ? (
            <Text style={[styles.muted, { marginTop: spacing.sm }]}>
              Tu plan: {modules.map((m) => MODULE_NAMES[m] ?? m).join(' · ') || 'solo funciones base'}
            </Text>
          ) : null}
          {(buildings?.length ?? 0) > 1 ? (
            <View style={{ marginTop: spacing.md }}>
              <BuildingSwitcher />
            </View>
          ) : null}
        </Card>

        {has('ADMIN_ASSISTANT') ? <ListItem
          icon="message-circle"
          iconColor={colors.primary}
          iconBg={colors.primaryLight}
          title="Asistente"
          subtitle="Pregunta por cobranza, incidencias y reglamento; redacta avisos"
          onPress={() => router.push('/(admin)/assistant')}
        /> : null}

        {has('PACKAGES') || has('VISITS') ? <ListItem
          icon="shield"
          iconColor={colors.ink}
          iconBg={colors.gray100}
          title="Modo caseta"
          subtitle="Registrar y entregar paquetes, visitas y pases"
          onPress={() => router.navigate('/(guard)/(tabs)')}
        /> : null}

        {com ? <SectionHeader title="Avisos a residentes" action="Nuevo aviso" onAction={() => setCompose(true)} /> : null}
        {!com || items === null ? null : items.length === 0 ? (
          <EmptyState icon="volume-2" title="Sin avisos" text="Publica cortes de agua, mantenimiento o asambleas. Les llega a todos los residentes en la app." action="Publicar aviso" onAction={() => setCompose(true)} />
        ) : (
          <View style={{ gap: spacing.sm }}>
            {items.slice(0, 15).map((a) => (
              <Card key={a.id}>
                <View style={styles.annHead}>
                  <Text style={styles.annTitle} numberOfLines={2}>{a.title}</Text>
                  <Text style={styles.date}>{shortDate(a.createdAt)}</Text>
                </View>
                <Text style={styles.annBody} numberOfLines={4}>{a.body}</Text>
                <Button title="Borrar" variant="ghost" icon="trash-2" size="md" onPress={() => remove(a)} accessibilityLabel={`Borrar aviso ${a.title}`} style={{ marginTop: spacing.sm, alignSelf: 'flex-start', paddingHorizontal: spacing.md }} />
              </Card>
            ))}
          </View>
        )}

        <SectionHeader title="Ayuda" />
        <ListItem
          icon="life-buoy"
          iconColor={colors.primary}
          iconBg={colors.primaryLight}
          title="Reportar un problema"
          subtitle={unread ? `${unread} ${unread === 1 ? 'respuesta nueva' : 'respuestas nuevas'} de UrbantIA` : 'Escríbenos si algo falla o quieres cambiar funciones'}
          right={unread ? <Badge label={String(unread)} color={colors.white} bg={colors.primary} /> : undefined}
          onPress={() => router.push('/(admin)/support')}
        />

        <SectionHeader title="Cuenta" />
        <ListItem icon="log-out" iconColor="#C4262B" iconBg={colors.errorLight} title="Cerrar sesión" onPress={confirmSignOut} />
        <Text style={styles.foot}>Configuración, alta de residentes y reportes completos en el panel web.</Text>
      </ScrollView>

      <Sheet
        visible={compose}
        title="Nuevo aviso"
        subtitle={`Lo verán todos los residentes de ${building?.name ?? 'el edificio'}.`}
        onClose={() => setCompose(false)}
        footer={<Button title="Publicar" icon="send" onPress={post} loading={posting} disabled={!title.trim() || !body.trim()} />}
      >
        <Text style={styles.label}>Título</Text>
        <TextInput
          value={title}
          onChangeText={setTitle}
          placeholder="Ej. Corte de agua el jueves"
          placeholderTextColor={colors.gray400}
          style={styles.input}
          maxLength={100}
          accessibilityLabel="Título del aviso"
        />
        <Text style={styles.label}>Mensaje</Text>
        <TextInput
          value={body}
          onChangeText={setBody}
          placeholder="Ej. De 9:00 a 14:00 por mantenimiento de la cisterna."
          placeholderTextColor={colors.gray400}
          style={[styles.input, { minHeight: 120, textAlignVertical: 'top' }]}
          multiline
          maxLength={1000}
          accessibilityLabel="Mensaje del aviso"
        />
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  bName: { fontSize: fontSize.md, fontWeight: '800', color: colors.text },
  muted: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 4 },
  annHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: spacing.sm },
  annTitle: { fontSize: fontSize.base, fontWeight: '800', color: colors.text, flex: 1 },
  date: { fontSize: fontSize.xs, color: colors.textMuted },
  annBody: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 6, lineHeight: 19 },
  label: { fontSize: fontSize.sm, fontWeight: '700', color: colors.gray700, marginTop: spacing.md, marginBottom: 8 },
  input: { borderWidth: 1.5, borderColor: colors.gray200, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, color: colors.text, backgroundColor: colors.white, minHeight: 48 },
  foot: { fontSize: fontSize.xs, color: colors.textMuted, textAlign: 'center', marginTop: spacing.lg },
});
