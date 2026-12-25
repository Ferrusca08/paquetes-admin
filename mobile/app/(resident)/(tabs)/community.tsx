/**
 * Resident — Comunidad: building announcements, incident reports and documents.
 */
import { useState, useCallback, useEffect } from 'react';
import { View, Text, StyleSheet, ScrollView, Alert, Linking, RefreshControl, TextInput } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { useAuth } from '../../../lib/hooks/useAuth';
import { useModules } from '../../../lib/hooks/useModules';
import {
  listAnnouncements,
  listDocuments,
  getDocumentUrl,
  listMyReports,
  createReport,
  getReportUploadUrl,
} from '../../../lib/graphql/operations';
import { uploadToS3 } from '../../../lib/upload';
import { PhotoPicker, PhotoThumbs } from '../../../components/PhotoStrip';
import { colors, spacing, fontSize, radius, fonts } from '../../../lib/theme';
import {
  Badge,
  Button,
  Card,
  Chip,
  EmptyState,
  FadeIn,
  haptic,
  IconBubble,
  IconName,
  ListItem,
  PageHeader,
  SectionHeader,
  Segmented,
  SkeletonList,
  useTabBarSpace, KeyboardAwareScrollView } from '../../../components/ui';

type Announcement = { id: string; title: string; body: string; createdAt: string };
type Doc = { id: string; title: string; createdAt: string };
type Report = { id: string; category: string; description: string; status: string; createdAt: string; photoUrls?: string[] | null };

const client = generateClient();
const CATEGORIES: { label: string; icon: IconName }[] = [
  { label: 'Mantenimiento', icon: 'tool' },
  { label: 'Seguridad', icon: 'shield' },
  { label: 'Limpieza', icon: 'trash-2' },
  { label: 'Ruido', icon: 'volume-x' },
  { label: 'Otro', icon: 'more-horizontal' },
];

const fmt = (d: string) => new Date(d).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric' });

export default function CommunityScreen() {
  const { user } = useAuth();
  const bottom = useTabBarSpace();
  const { has } = useModules();
  const community = has('COMMUNITY');
  const [pickedTab, setTab] = useState<'news' | 'reports' | 'docs'>('news');
  // Without Comunicados y reportes only the building's documents remain.
  const tab = community ? pickedTab : 'docs';
  const params = useLocalSearchParams<{ tab?: string }>();
  useEffect(() => {
    if (params.tab !== 'reports') return;
    router.setParams({ tab: undefined as any });
    setTab('reports');
  }, [params.tab]);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [reports, setReports] = useState<Report[]>([]);

  // Report form
  const [category, setCategory] = useState(CATEGORIES[0].label);
  const [description, setDescription] = useState('');
  const [photos, setPhotos] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);

  const load = useCallback(async () => {
    if (!user?.buildingId) return;
    const res = await Promise.allSettled([
      community ? client.graphql({ query: listAnnouncements, variables: { buildingId: user.buildingId } }) : Promise.resolve(null),
      client.graphql({ query: listDocuments, variables: { buildingId: user.buildingId } }),
      community && user.residentId
        ? client.graphql({ query: listMyReports, variables: { residentId: user.residentId } })
        : Promise.resolve(null),
    ]);
    const [a, d, r] = res.map((x) => (x.status === 'fulfilled' ? (x.value as any)?.data : null));
    if (a) setAnnouncements(a.listAnnouncements.items || []);
    if (d) setDocs(d.listDocuments.items || []);
    if (r) setReports(r.listMyReports.items || []);
    setLoaded(true);
  }, [user?.buildingId, user?.residentId, community]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const openDoc = async (id: string) => {
    if (!user?.buildingId) return;
    try {
      const res = (await client.graphql({
        query: getDocumentUrl,
        variables: { buildingId: user.buildingId, documentId: id },
      })) as { data: { getDocumentUrl: string } };
      if (res.data.getDocumentUrl) Linking.openURL(res.data.getDocumentUrl);
    } catch {
      Alert.alert('Error', 'No se pudo abrir el documento');
    }
  };

  const submitReport = async () => {
    if (!description.trim() || !user?.buildingId || !user?.residentId) return;
    setSubmitting(true);
    try {
      const photoKeys: string[] = [];
      for (const uri of photos) {
        const up = (await client.graphql({ query: getReportUploadUrl, variables: { fileExtension: 'jpg' } })) as {
          data: { getReportUploadUrl: { uploadUrl: string; uploadKey: string } };
        };
        try {
          await uploadToS3(up.data.getReportUploadUrl.uploadUrl, uri);
        } catch {
          throw new Error('PHOTO');
        }
        photoKeys.push(up.data.getReportUploadUrl.uploadKey);
      }
      await client.graphql({
        query: createReport,
        variables: {
          input: {
            buildingId: user.buildingId,
            residentId: user.residentId,
            category,
            description: description.trim(),
            photoKeys: photoKeys.length ? photoKeys : null,
          },
        },
      });
      haptic('success');
      setDescription('');
      setPhotos([]);
      setSent(true);
      setTimeout(() => setSent(false), 4000);
      load();
    } catch (e) {
      haptic('error');
      Alert.alert(
        'No se pudo enviar',
        (e as Error)?.message === 'PHOTO'
          ? 'No pudimos subir una de las fotos. Revisa tu conexión e intenta de nuevo.'
          : 'No se pudo enviar tu reporte. Intenta de nuevo.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const openReports = reports.filter((r) => r.status !== 'RESOLVED').length;

  return (
    <View style={styles.flex}>
      <PageHeader title="Comunidad" subtitle={community ? 'Avisos, reportes y documentos' : 'Documentos del edificio'} />
      {community ? <View style={styles.segWrap}>
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: 'news', label: 'Avisos' },
            { value: 'reports', label: 'Reportes', count: openReports },
            { value: 'docs', label: 'Documentos' },
          ]}
        />
      </View> : null}

      <KeyboardAwareScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottom }]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />}
        keyboardShouldPersistTaps="handled"
      >
        {!community && has('ASSEMBLIES') ? (
          <Card padded={false} style={{ marginBottom: spacing.sm }}>
            <ListItem
              icon="check-square"
              iconColor={colors.success}
              iconBg={colors.successLight}
              title="Asambleas y votaciones"
              subtitle="Vota y consulta resultados"
              onPress={() => router.navigate('/(resident)/assemblies')}
            />
          </Card>
        ) : null}
        {!loaded ? (
          <SkeletonList rows={3} />
        ) : tab === 'news' ? (
          <>
            {has('ASSEMBLIES') ? <Card padded={false} style={{ marginBottom: spacing.sm }}>
              <ListItem
                icon="check-square"
                iconColor={colors.success}
                iconBg={colors.successLight}
                title="Asambleas y votaciones"
                subtitle="Vota y consulta resultados"
                onPress={() => router.navigate('/(resident)/assemblies')}
              />
            </Card> : null}
            {announcements.length === 0 ? (
              <EmptyState icon="volume-2" title="Sin avisos por ahora" text="Cuando la administración publique un aviso lo verás aquí y te llegará una notificación." />
            ) : (
              <View style={{ gap: spacing.sm }}>
                {announcements.map((a, i) => (
                  <FadeIn key={a.id} index={i}>
                    <Card>
                      <View style={styles.newsHead}>
                        <IconBubble icon="volume-2" size={36} />
                        <View style={{ flex: 1 }}>
                          <Text style={styles.newsTitle}>{a.title}</Text>
                          <Text style={styles.date}>{fmt(a.createdAt)}</Text>
                        </View>
                      </View>
                      <Text style={styles.newsBody}>{a.body}</Text>
                    </Card>
                  </FadeIn>
                ))}
              </View>
            )}
          </>
        ) : tab === 'reports' ? (
          <>
            <Card>
              <Text style={styles.formTitle}>¿Qué quieres reportar?</Text>
              <Text style={styles.formSub}>La administración lo recibe y te avisa cuando quede.</Text>
              <View style={[styles.chips, { marginTop: spacing.md }]}>
                {CATEGORIES.map((c) => (
                  <Chip key={c.label} label={c.label} icon={c.icon} selected={category === c.label} onPress={() => setCategory(c.label)} />
                ))}
              </View>
              <Text style={styles.label}>Cuéntanos qué pasa</Text>
              <TextInput
                style={styles.textarea}
                value={description}
                onChangeText={setDescription}
                placeholder="Ej. La luz del pasillo del piso 10 no enciende"
                placeholderTextColor={colors.gray400}
                multiline
                maxLength={500}
                accessibilityLabel="Descripción del reporte"
                textAlignVertical="top"
              />
              <Text style={styles.label}>Fotos (opcional, hasta 3)</Text>
              <PhotoPicker photos={photos} onChange={setPhotos} disabled={submitting} />
              {sent ? (
                <View style={styles.sent} accessibilityLiveRegion="polite">
                  <Feather name="check-circle" size={16} color={colors.success} />
                  <Text style={styles.sentText}>Enviado. Gracias por reportarlo.</Text>
                </View>
              ) : null}
              <Button title="Enviar reporte" icon="send" onPress={submitReport} loading={submitting} disabled={!description.trim()} style={{ marginTop: spacing.md }} />
            </Card>

            {reports.length > 0 ? (
              <>
                <SectionHeader title="Mis reportes" />
                <View style={{ gap: spacing.sm }}>
                  {reports.map((r, i) => {
                    const done = r.status === 'RESOLVED';
                    return (
                      <FadeIn key={r.id} index={i}>
                        <Card>
                          <View style={styles.reportHead}>
                            <Text style={styles.newsTitle}>{r.category}</Text>
                            <Badge
                              label={done ? 'Resuelto' : 'En revisión'}
                              color={done ? colors.success : colors.warning}
                              bg={done ? colors.successLight : colors.warningLight}
                            />
                          </View>
                          <Text style={styles.date}>{fmt(r.createdAt)}</Text>
                          <Text style={styles.newsBody}>{r.description}</Text>
                          {r.photoUrls?.length ? (
                            <View style={{ marginTop: spacing.sm }}>
                              <PhotoThumbs urls={r.photoUrls} size={56} />
                            </View>
                          ) : null}
                        </Card>
                      </FadeIn>
                    );
                  })}
                </View>
              </>
            ) : null}
          </>
        ) : docs.length === 0 ? (
          <EmptyState icon="file-text" title="Sin documentos" text="Reglamentos, actas y otros documentos del edificio aparecerán aquí." />
        ) : (
          <View style={{ gap: spacing.sm }}>
            {docs.map((d, i) => (
              <FadeIn key={d.id} index={i}>
                <ListItem
                  icon="file-text"
                  title={d.title}
                  subtitle={`Publicado ${fmt(d.createdAt)}`}
                  onPress={() => openDoc(d.id)}
                  accessibilityLabel={`Abrir documento ${d.title}`}
                />
              </FadeIn>
            ))}
          </View>
        )}
      </KeyboardAwareScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  segWrap: { paddingHorizontal: spacing.md, paddingTop: spacing.sm, paddingBottom: spacing.md },
  content: { paddingHorizontal: spacing.md },
  newsHead: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  newsTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.text, flexShrink: 1 },
  date: { fontSize: fontSize.xs, color: colors.textMuted, marginTop: 2 },
  newsBody: { fontSize: fontSize.sm, color: colors.gray600, marginTop: 10, lineHeight: 20 },
  formTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text },
  formSub: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 4 },
  label: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginTop: spacing.md, marginBottom: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  textarea: {
    minHeight: 110,
    borderWidth: 1.5,
    borderColor: colors.gray200,
    borderRadius: radius.md,
    padding: 14,
    fontSize: 16,
    color: colors.text,
    backgroundColor: colors.white,
  },
  sent: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: spacing.sm },
  sentText: { color: '#0B6B36', fontWeight: '600', fontSize: fontSize.sm },
  reportHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
});
