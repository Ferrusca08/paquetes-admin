import { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Image,
} from 'react-native';
import { SvgUri } from 'react-native-svg';
import { useLocalSearchParams, useNavigation } from 'expo-router';
import { useAuth } from '../../lib/hooks/useAuth';
import { generateClient } from 'aws-amplify/api';
import { getPackage } from '../../lib/graphql/operations';
import { deliveryProof, isPendingPackage, packageDelay } from '../../lib/packageInfo';
import { colors, fonts, spacing, fontSize, radius, statusConfig } from '../../lib/theme';
import { Badge, Button, Card, EmptyState } from '../../components/ui';
import { PickupShareSheet } from '../../components/PickupShareSheet';

type Package = {
  id: string;
  residentName: string;
  status: keyof typeof statusConfig;
  carrier?: string;
  trackingNumber?: string;
  pickupCode: string;
  receivedByName?: string | null;
  deliveryMethod?: string | null;
  pickedUpByName?: string | null;
  deliveredByName?: string | null;
  signatureUrl?: string | null;
  signatureMissing?: boolean | null;
  evidencePhotoUrl?: string | null;
  evidenceMissing?: boolean | null;
  deliveredAt?: string;
  createdAt: string;
  buildingId: string;
  shareToken?: string | null;
  sharedPickerName?: string | null;
};

const longDate = (iso: string) =>
  new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });

const client = generateClient();

export default function PackageDetailScreen() {
  const params = useLocalSearchParams<{ id: string; buildingId?: string }>();
  const { user } = useAuth();
  const id = params.id;
  const buildingId = params.buildingId || user?.buildingId;
  const navigation = useNavigation();
  const [pkg, setPkg] = useState<Package | null>(null);
  const [loading, setLoading] = useState(true);
  const [sharing, setSharing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [signatureFailed, setSignatureFailed] = useState(false);
  const [photoFailed, setPhotoFailed] = useState(false);

  useEffect(() => {
    navigation.setOptions({ title: 'Detalle de paquete', headerShown: true });
  }, [navigation]);

  useEffect(() => {
    if (!id || !buildingId) return;
    setLoading(true);
    setFailed(false);
    (
      client.graphql({
        query: getPackage,
        variables: { buildingId, packageId: id },
      }) as Promise<{ data: { getPackage: Package | null } }>
    )
      .then((result) => {
        const p = result.data.getPackage;
        if (p) setPkg(p);
      })
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, [id, buildingId, attempt]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  if (!pkg) {
    return (
      <View style={styles.center}>
        {failed ? (
          <EmptyState icon="wifi-off" title="No pudimos cargar tu paquete" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={() => setAttempt((n) => n + 1)} />
        ) : (
          <EmptyState icon="package" title="No encontramos este paquete" text="Puede que ya no esté en el historial. Revisa la pestaña Paquetes." />
        )}
      </View>
    );
  }

  const cfg = statusConfig[pkg.status] ?? statusConfig.RECIBIDO;
  const isPending = isPendingPackage(pkg);
  const delay = isPending ? packageDelay(pkg.createdAt) : null;
  const delivered = pkg.status === 'ENTREGADO';
  const proof = delivered ? deliveryProof(pkg.deliveryMethod) : null;
  // With the code alone the caseta may not write a name down: it was the resident's code.
  const receiver = delivered ? pkg.pickedUpByName || (proof === 'Código' ? pkg.residentName : null) : null;
  const hasPhoto = delivered && !!(pkg.evidencePhotoUrl || pkg.evidenceMissing);
  const photoLabel = pkg.deliveryMethod === 'SIGNATURE_NO_CODE' ? 'Identificación de quien recogió' : 'Foto de la entrega';

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Card style={styles.card}>
        <View style={styles.badges}>
          {isPending ? (
            <Badge label="Por recoger" color={colors.primaryDark} bg={colors.primaryLight} icon="package" />
          ) : (
            <Badge label={cfg.label} color={cfg.color} bg={cfg.bg} icon={cfg.icon} />
          )}
          {delay ? <Badge icon="clock" {...delay} /> : null}
        </View>

        {isPending ? (
          <View style={styles.codeBox} accessible accessibilityLabel={`Código ${pkg.pickupCode.split('').join(' ')}`}>
            <Text style={styles.codeLabel}>Código</Text>
            <Text style={styles.codeValue} numberOfLines={1} adjustsFontSizeToFit>{pkg.pickupCode}</Text>
            <Text style={styles.codeHint}>Dilo en caseta para recogerlo</Text>
          </View>
        ) : null}

        <Text style={styles.cardTitle}>Información del paquete</Text>
        {!isPending && pkg.pickupCode ? <DetailRow label="Código" value={pkg.pickupCode} /> : null}
        <DetailRow label="Transportista" value={pkg.carrier || '—'} />
        <DetailRow label="Guía" value={pkg.trackingNumber || '—'} />
        {pkg.deliveredAt ? (
          <DetailRow label="Fecha de entrega" value={longDate(pkg.deliveredAt)} />
        ) : (
          <DetailRow label="Fecha de recepción" value={longDate(pkg.createdAt)} />
        )}
        {proof ? <DetailRow label="Recibido con" value={proof} /> : null}
        {receiver ? <DetailRow label="Quién recogió" value={receiver} /> : null}
        {delivered ? <DetailRow label="Guardia que entregó" value={pkg.deliveredByName || '—'} /> : null}
        <DetailRow label="Guardia que recibió" value={pkg.receivedByName || '—'} last />
      </Card>

      {proof === 'Firma' || hasPhoto ? (
        <Card style={[styles.card, styles.evidence]}>
          <Text style={styles.cardTitle}>Evidencia de entrega</Text>
          {proof !== 'Firma' ? null : pkg.signatureUrl && !signatureFailed ? (
            <View style={styles.signature} accessible accessibilityRole="image" accessibilityLabel={`Firma de ${receiver ?? 'quien recogió'}`}>
              <SvgUri uri={pkg.signatureUrl} width="100%" height="100%" onError={() => setSignatureFailed(true)} />
            </View>
          ) : (
            <Text style={styles.evidenceNote}>
              {pkg.signatureMissing
                ? 'Se entregó con firma, pero la imagen no se guardó. Pregunta en la administración.'
                : 'No pudimos mostrar la firma. Intenta de nuevo más tarde.'}
            </Text>
          )}
          {proof === 'Firma' && receiver ? <Text style={styles.evidenceNote}>Firmó {receiver}</Text> : null}
          {hasPhoto ? (
            <View style={styles.photoBlock}>
              <Text style={styles.photoLabel}>{photoLabel}</Text>
              {pkg.evidencePhotoUrl && !photoFailed ? (
                <Image
                  source={{ uri: pkg.evidencePhotoUrl }}
                  style={styles.photo}
                  resizeMode="contain"
                  accessibilityLabel={photoLabel}
                  onError={() => setPhotoFailed(true)}
                />
              ) : (
                <Text style={styles.evidenceNote}>
                  {pkg.evidenceMissing
                    ? 'Se tomó la foto, pero la imagen no se guardó. Pregunta en la administración.'
                    : 'No pudimos mostrar la foto. Intenta de nuevo más tarde.'}
                </Text>
              )}
            </View>
          ) : null}
        </Card>
      ) : null}

      {isPending ? (
        <View style={styles.shareBlock}>
          <Text style={[styles.shareLead, !!pkg.shareToken && styles.sharedNote]}>
            {pkg.shareToken
              ? `Ficha compartida${pkg.sharedPickerName ? ` con ${pkg.sharedPickerName}` : ''}`
              : '¿Lo recoge alguien más? Compártele una ficha con QR.'}
          </Text>
          <Button
            title={pkg.shareToken ? 'Ver ficha de retiro' : 'Compartir ficha de retiro'}
            icon={pkg.shareToken ? 'maximize' : 'share-2'}
            variant="secondary"
            size="md"
            onPress={() => setSharing(true)}
          />
        </View>
      ) : null}
      <PickupShareSheet
        pkg={sharing ? pkg : null}
        onClose={() => setSharing(false)}
        onChanged={(_, shareToken, sharedPickerName) => setPkg((p) => (p ? { ...p, shareToken, sharedPickerName } : p))}
      />
    </ScrollView>
  );
}

function DetailRow({ label, value, last }: { label: string; value: string; last?: boolean }) {
  return (
    <View style={[styles.row, last && styles.rowLast]}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={styles.rowValue} selectable>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.md, paddingBottom: spacing.xxl },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  card: { gap: spacing.md },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  codeBox: { backgroundColor: colors.primary, borderRadius: radius.lg, padding: spacing.md, alignItems: 'center' },
  codeLabel: { fontSize: fontSize.sm, fontWeight: '700', color: colors.white },
  codeValue: { fontFamily: fonts.display, fontSize: 48, lineHeight: 60, color: colors.white, letterSpacing: 6 },
  codeHint: { fontSize: fontSize.sm, color: colors.white },
  cardTitle: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.md,
    paddingBottom: 12,
    marginBottom: -4,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray100,
  },
  rowLast: { borderBottomWidth: 0, paddingBottom: 0, marginBottom: 0 },
  rowLabel: { fontSize: fontSize.sm, color: colors.textMuted },
  rowValue: { flex: 1, fontSize: fontSize.sm, fontWeight: '600', color: colors.text, textAlign: 'right' },
  evidence: { marginTop: spacing.md },
  signature: { height: 170, borderRadius: radius.md, borderWidth: 1, borderColor: colors.gray100, backgroundColor: colors.white, overflow: 'hidden' },
  photoBlock: { gap: spacing.sm },
  photoLabel: { fontSize: fontSize.sm, fontWeight: '700', color: colors.text },
  photo: { width: '100%', height: 240, borderRadius: radius.md, backgroundColor: colors.gray100 },
  evidenceNote: { fontSize: fontSize.sm, lineHeight: 20, color: colors.textMuted, textAlign: 'center' },
  shareBlock: { marginTop: spacing.lg, gap: spacing.sm },
  shareLead: { fontSize: fontSize.sm, color: colors.textMuted, textAlign: 'center' },
  sharedNote: { color: colors.success, fontWeight: '600' },
});
