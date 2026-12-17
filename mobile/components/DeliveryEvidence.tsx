import { View, Text, StyleSheet, Image, Modal, ScrollView } from 'react-native';
import { SvgUri } from 'react-native-svg';
import { Feather } from '@expo/vector-icons';
import { PressableScale } from './ui';
import { colors, spacing, fontSize, radius } from '../lib/theme';

/** A delivered package with its proof, as returned by the delivered-package queries. */
export type DeliveredPkg = {
  id: string;
  residentName: string;
  recipientName?: string | null;
  packageType?: string | null;
  packageDescription?: string | null;
  towerName?: string | null;
  unitNumber?: string | null;
  carrier?: string | null;
  trackingNumber?: string | null;
  createdAt: string;
  receivedByName?: string | null;
  deliveredAt?: string | null;
  deliveredByName?: string | null;
  deliveryMethod?: string | null;
  pickedUpByName?: string | null;
  signatureUrl?: string | null;
  evidencePhotoUrl?: string | null;
  signatureMissing?: boolean | null;
  evidenceMissing?: boolean | null;
};

export const METHOD_LABEL: Record<string, string> = {
  CODE: 'Con código',
  SHARED: 'Ficha compartida (QR)',
  SIGNATURE: 'Con firma',
  SIGNATURE_NO_CODE: 'Sin código · identificación y firma',
  OFFLINE_SIGNATURE: 'Firma sin conexión',
};

const TYPE_LABEL: Record<string, string> = { CAJA: 'Caja', SOBRE: 'Sobre', BOLSA: 'Bolsa', OTRO: 'Otro' };
export const pkgTypeLabel = (t?: string | null, desc?: string | null) =>
  t === 'OTRO' && desc ? desc : t ? TYPE_LABEL[t] ?? '' : '';

export const fullDate = (iso?: string | null) =>
  iso
    ? new Date(iso).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '—';

const unitLabel = (t?: string | null, u?: string | null) => [t, u ? `Depto ${u}` : ''].filter(Boolean).join(' · ');

function Missing({ what }: { what: string }) {
  return (
    <View style={styles.missing}>
      <Feather name="alert-triangle" size={16} color={colors.warning} />
      <Text style={styles.missingText}>{what} se registró, pero el archivo no se guardó (falló la subida desde el teléfono).</Text>
    </View>
  );
}

/** Full-screen sheet with the delivery details, the signature and the ID / evidence photo. */
export function DeliveryEvidenceSheet({ pkg, onClose }: { pkg: DeliveredPkg | null; onClose: () => void }) {
  const evLabel = pkg?.deliveryMethod === 'SIGNATURE_NO_CODE' ? 'Identificación' : 'Foto de evidencia';
  return (
    <Modal visible={!!pkg} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      {pkg && (
        <View style={styles.sheet}>
          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle}>Evidencia de entrega</Text>
            <PressableScale onPress={onClose} style={styles.sheetClose} accessibilityRole="button" accessibilityLabel="Cerrar">
              <Feather name="x" size={22} color={colors.gray700} />
            </PressableScale>
          </View>
          <ScrollView contentContainerStyle={{ padding: spacing.md, paddingBottom: 60, gap: spacing.md }}>
            <View style={styles.infoCard}>
              <Text style={styles.title}>
                {[pkgTypeLabel(pkg.packageType, pkg.packageDescription), pkg.carrier].filter(Boolean).join(' · ') || 'Paquete'}
              </Text>
              <Text style={styles.sub}>{unitLabel(pkg.towerName, pkg.unitNumber)}</Text>
              {[
                ['Entregado', fullDate(pkg.deliveredAt)],
                ['Método', pkg.deliveryMethod ? METHOD_LABEL[pkg.deliveryMethod] ?? pkg.deliveryMethod : METHOD_LABEL.CODE],
                ['Recibió', pkg.pickedUpByName || (!pkg.deliveryMethod || pkg.deliveryMethod === 'CODE' ? `${pkg.residentName} (código)` : '—')],
                ['Entregó (guardia)', pkg.deliveredByName || '—'],
                ['Destinatario', pkg.recipientName || pkg.residentName],
                ['Guía', pkg.trackingNumber || '—'],
                ['Llegó', fullDate(pkg.createdAt) + (pkg.receivedByName ? ` · ${pkg.receivedByName}` : '')],
              ].map(([k, v]) => (
                <View key={k} style={styles.infoRow}>
                  <Text style={styles.infoKey}>{k}</Text>
                  <Text style={styles.infoVal}>{v}</Text>
                </View>
              ))}
            </View>

            {pkg.signatureUrl ? (
              <View style={styles.infoCard}>
                <Text style={styles.label}>Firma</Text>
                <View style={styles.sigBox}>
                  <SvgUri uri={pkg.signatureUrl} width="100%" height="100%" />
                </View>
              </View>
            ) : pkg.signatureMissing ? (
              <View style={styles.infoCard}>
                <Text style={styles.label}>Firma</Text>
                <Missing what="La firma" />
              </View>
            ) : null}

            {pkg.evidencePhotoUrl ? (
              <View style={styles.infoCard}>
                <Text style={styles.label}>{evLabel}</Text>
                <Image
                  source={{ uri: pkg.evidencePhotoUrl }}
                  style={styles.photo}
                  resizeMode="contain"
                  accessibilityLabel={evLabel}
                />
              </View>
            ) : pkg.evidenceMissing ? (
              <View style={styles.infoCard}>
                <Text style={styles.label}>{evLabel}</Text>
                <Missing what={pkg.deliveryMethod === 'SIGNATURE_NO_CODE' ? 'La identificación' : 'La foto'} />
              </View>
            ) : null}

            {!pkg.signatureUrl && !pkg.evidencePhotoUrl && !pkg.signatureMissing && !pkg.evidenceMissing && (
              <Text style={styles.note}>
                {!pkg.deliveryMethod || pkg.deliveryMethod === 'CODE'
                  ? 'Se entregó con el código de retiro del residente; no se pide firma ni foto.'
                  : 'Esta entrega no tiene firma ni foto guardadas.'}
              </Text>
            )}
          </ScrollView>
        </View>
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1, backgroundColor: colors.gray50 },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray100,
    backgroundColor: colors.white,
  },
  sheetTitle: { fontSize: fontSize.lg, fontWeight: '700', color: colors.gray900 },
  sheetClose: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  infoCard: { backgroundColor: colors.white, borderRadius: radius.lg, padding: spacing.md, borderWidth: 1, borderColor: colors.gray100, gap: 6 },
  title: { fontSize: fontSize.md, fontWeight: '700', color: colors.gray900 },
  sub: { fontSize: fontSize.sm, color: colors.gray500, marginBottom: 4 },
  infoRow: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.md, paddingVertical: 4 },
  infoKey: { fontSize: fontSize.sm, color: colors.gray500 },
  infoVal: { fontSize: fontSize.sm, color: colors.gray900, fontWeight: '600', flex: 1, textAlign: 'right' },
  label: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700 },
  sigBox: { height: 160, borderRadius: radius.md, borderWidth: 1, borderColor: colors.gray100, backgroundColor: colors.white, overflow: 'hidden' },
  photo: { width: '100%', height: 260, borderRadius: radius.md, backgroundColor: colors.gray100 },
  missing: { flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-start', backgroundColor: colors.warningLight, borderRadius: radius.md, padding: spacing.sm },
  missingText: { flex: 1, fontSize: fontSize.sm, color: colors.gray700 },
  note: { textAlign: 'center', fontSize: fontSize.sm, color: colors.gray500, marginTop: spacing.md },
});
