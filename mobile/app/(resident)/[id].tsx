import { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { useLocalSearchParams, useNavigation } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { getPackage } from '../../lib/graphql/operations';
import { colors, spacing, fontSize, radius, statusConfig } from '../../lib/theme';
import { Button } from '../../components/ui';
import { PickupShareSheet } from '../../components/PickupShareSheet';

type Package = {
  id: string;
  residentName: string;
  towerName?: string;
  unitNumber?: string;
  status: keyof typeof statusConfig;
  carrier?: string;
  trackingNumber?: string;
  pickupCode: string;
  registeredBy: string;
  deliveredBy?: string;
  deliveredAt?: string;
  createdAt: string;
  expiresAt?: string;
  buildingId: string;
  shareToken?: string | null;
  sharedPickerName?: string | null;
  returnedAt?: string | null;
  returnReason?: string | null;
};

const DAY = 86_400_000;

const client = generateClient();

export default function PackageDetailScreen() {
  const { id, buildingId } = useLocalSearchParams<{ id: string; buildingId: string }>();
  const navigation = useNavigation();
  const [pkg, setPkg] = useState<Package | null>(null);
  const [loading, setLoading] = useState(true);
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    navigation.setOptions({ title: 'Detalle de paquete', headerShown: true });
  }, [navigation]);

  useEffect(() => {
    if (!id || !buildingId) return;
    (
      client.graphql({
        query: getPackage,
        variables: { buildingId, packageId: id },
      }) as Promise<{ data: { getPackage: Package | null } }>
    )
      .then((result) => {
        const p = result.data.getPackage;
        if (!p) Alert.alert('Error', 'Paquete no encontrado');
        else setPkg(p);
      })
      .catch(() => Alert.alert('Error', 'No se pudo cargar el paquete'))
      .finally(() => setLoading(false));
  }, [id, buildingId]);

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
        <Text style={styles.errorText}>Paquete no encontrado</Text>
      </View>
    );
  }

  const cfg = statusConfig[pkg.status] ?? statusConfig.RECIBIDO;
  const isPending = pkg.status === 'RECIBIDO' || pkg.status === 'NOTIFICADO';
  const isDelivered = pkg.status === 'ENTREGADO';
  // Forgotten-package escalation: from day 15 the resident sees the return date.
  const days = Math.floor((Date.now() - new Date(pkg.createdAt).getTime()) / DAY);
  const returnOn = new Date(new Date(pkg.createdAt).getTime() + 30 * DAY).toLocaleDateString('es-MX', { day: 'numeric', month: 'long' });

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      {/* Status header */}
      <View style={[styles.statusHeader, { backgroundColor: cfg.bg }]}>
        <Text style={[styles.statusLabel, { color: cfg.color }]}>{cfg.label}</Text>
        {isDelivered && pkg.deliveredAt && (
          <Text style={[styles.statusDate, { color: cfg.color }]}>
            Entregado el {new Date(pkg.deliveredAt).toLocaleDateString('es-MX', {
              day: '2-digit', month: 'long', year: 'numeric',
            })}
          </Text>
        )}
        {pkg.status === 'DEVUELTO' && (
          <Text style={[styles.statusDate, { color: cfg.color }]}>
            Devuelto a la paquetería{pkg.returnedAt ? ` el ${new Date(pkg.returnedAt).toLocaleDateString('es-MX', { day: 'numeric', month: 'long' })}` : ''}
            {pkg.returnReason ? ` · ${pkg.returnReason}` : ''}
          </Text>
        )}
      </View>

      {isPending && days >= 15 && (
        <View style={[styles.returnWarn, days >= 30 && { backgroundColor: colors.errorLight, borderColor: colors.error }]}>
          <Text style={[styles.returnWarnTitle, days >= 30 && { color: colors.error }]}>
            {days >= 30 ? '⚠️ Este paquete se va a devolver' : `⏳ Lleva ${days} días en caseta`}
          </Text>
          <Text style={styles.returnWarnText}>
            {days >= 30
              ? 'Ya pasaron 30 días. Recógelo hoy o la caseta lo devolverá a la paquetería.'
              : `Si no lo recoges antes del ${returnOn}, se devolverá al remitente.`}
          </Text>
        </View>
      )}

      {/* Pickup code — only shown when pending */}
      {isPending && (
        <View style={styles.codeSection}>
          <Text style={styles.codeInstructions}>
            Muestra este código en recepción para retirar tu paquete
          </Text>
          <View style={styles.codeBox}>
            <Text style={styles.codeValue}>{pkg.pickupCode}</Text>
          </View>
          {pkg.expiresAt && (
            <Text style={styles.codeExpiry}>
              Vence el {new Date(pkg.expiresAt).toLocaleDateString('es-MX', {
                day: '2-digit', month: 'long', year: 'numeric',
              })}
            </Text>
          )}
          <View style={styles.shareBlock}>
            {pkg.shareToken ? (
              <Text style={styles.sharedNote}>
                Ficha compartida{pkg.sharedPickerName ? ` con ${pkg.sharedPickerName}` : ''}
              </Text>
            ) : (
              <Text style={styles.shareLead}>¿Lo recoge alguien más? Compártele una ficha con QR.</Text>
            )}
            <Button
              title={pkg.shareToken ? 'Ver ficha de retiro' : 'Compartir ficha de retiro'}
              icon={pkg.shareToken ? 'maximize' : 'share-2'}
              variant="secondary"
              size="md"
              onPress={() => setSharing(true)}
            />
          </View>
        </View>
      )}

      {/* Package details */}
      <View style={styles.detailsCard}>
        <Text style={styles.cardTitle}>Información del paquete</Text>

        <DetailRow label="Transportista" value={pkg.carrier ?? '—'} />
        {pkg.trackingNumber && (
          <DetailRow label="Número de rastreo" value={pkg.trackingNumber} mono />
        )}
        <DetailRow
          label="Fecha de llegada"
          value={new Date(pkg.createdAt).toLocaleDateString('es-MX', {
            weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
          })}
        />
        {pkg.towerName && <DetailRow label="Torre" value={pkg.towerName} />}
        {pkg.unitNumber && <DetailRow label="Departamento" value={pkg.unitNumber} />}
        {isDelivered && pkg.deliveredAt && (
          <DetailRow
            label="Fecha de entrega"
            value={new Date(pkg.deliveredAt).toLocaleDateString('es-MX', {
              weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
            })}
          />
        )}
      </View>
      <PickupShareSheet
        pkg={sharing ? pkg : null}
        onClose={() => setSharing(false)}
        onChanged={(_, shareToken, sharedPickerName) => setPkg((p) => (p ? { ...p, shareToken, sharedPickerName } : p))}
      />
    </ScrollView>
  );
}

function DetailRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={[styles.rowValue, mono && styles.rowValueMono]} numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray50 },
  content: { paddingBottom: spacing.xxl },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
  errorText: { fontSize: fontSize.base, color: colors.error },
  returnWarn: {
    margin: spacing.md,
    marginBottom: 0,
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.warning,
    backgroundColor: colors.warningLight,
    gap: 4,
  },
  returnWarnTitle: { fontSize: fontSize.base, fontWeight: '700', color: colors.warning },
  returnWarnText: { fontSize: fontSize.sm, color: colors.text, lineHeight: 19 },
  statusHeader: {
    padding: spacing.lg,
    alignItems: 'center',
  },
  statusLabel: {
    fontSize: fontSize.xl,
    fontWeight: '700',
  },
  statusDate: {
    fontSize: fontSize.sm,
    marginTop: 4,
    opacity: 0.8,
  },
  codeSection: {
    backgroundColor: colors.white,
    margin: spacing.md,
    borderRadius: radius.lg,
    padding: spacing.lg,
    alignItems: 'center',
    shadowColor: colors.black,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 8,
    elevation: 4,
  },
  codeInstructions: {
    fontSize: fontSize.sm,
    color: colors.gray600,
    textAlign: 'center',
    marginBottom: spacing.md,
  },
  codeBox: {
    backgroundColor: colors.primary,
    borderRadius: radius.md,
    paddingVertical: spacing.lg,
    paddingHorizontal: spacing.xl,
    minWidth: 200,
    alignItems: 'center',
  },
  codeValue: {
    fontSize: fontSize.hero,
    fontWeight: '900',
    color: colors.white,
    letterSpacing: 8,
  },
  shareBlock: { alignSelf: 'stretch', marginTop: spacing.md, paddingTop: spacing.md, borderTopWidth: 1, borderTopColor: colors.gray100, gap: spacing.sm },
  shareLead: { fontSize: fontSize.sm, color: colors.gray600, textAlign: 'center' },
  sharedNote: { fontSize: fontSize.sm, color: colors.success, fontWeight: '600', textAlign: 'center' },
  codeExpiry: {
    fontSize: fontSize.xs,
    color: colors.gray400,
    marginTop: spacing.sm,
  },
  detailsCard: {
    backgroundColor: colors.white,
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
    borderRadius: radius.lg,
    padding: spacing.md,
    shadowColor: colors.black,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 4,
    elevation: 2,
  },
  cardTitle: {
    fontSize: fontSize.md,
    fontWeight: '700',
    color: colors.gray800,
    marginBottom: spacing.md,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray100,
  },
  rowLabel: {
    fontSize: fontSize.sm,
    color: colors.gray500,
    flex: 1,
  },
  rowValue: {
    fontSize: fontSize.sm,
    color: colors.gray900,
    fontWeight: '500',
    flex: 2,
    textAlign: 'right',
  },
  rowValueMono: {
    fontFamily: 'monospace',
    letterSpacing: 0.5,
  },
});
