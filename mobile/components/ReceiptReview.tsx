/** What the administration decided about a receipt. Same pieces for fees and amenities. */
import { Image, Linking, StyleSheet, Text, View } from 'react-native';
import { colors, fontSize, radius, spacing } from '../lib/theme';
import { Button, Card } from './ui';

export const stamp = (iso: string) => new Date(iso).toLocaleString('es-MX', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false });

/** The two things the administration wrote, and who to talk to about it. */
export function Rejection({ reason, detail, at, receiptUrl, phone }: { reason?: string | null; detail?: string | null; at?: string | null; receiptUrl?: string | null; phone?: string | null }) {
  return (
    <View style={styles.box}>
      <Text style={styles.title}>La administración rechazó tu comprobante</Text>
      {reason ? <><Text style={styles.label}>Motivo</Text><Text style={styles.reason}>{reason}</Text></> : null}
      {detail ? <><Text style={styles.label}>Explicación</Text><Text style={styles.text}>{detail}</Text></> : null}
      {receiptUrl ? <Image source={{ uri: receiptUrl }} style={styles.thumb} accessibilityLabel="Comprobante rechazado" /> : null}
      {at ? <Text style={styles.at}>Rechazado el {stamp(at)}</Text> : null}
      <CallAdmin phone={phone} />
    </View>
  );
}

export function CallAdmin({ phone }: { phone?: string | null }) {
  return (
    <View style={styles.call}>
      <Text style={styles.text}>{phone ? 'Si crees que hubo un error, llama a administración o acude directamente a su oficina.' : 'Si crees que hubo un error, acude directamente a la oficina de administración.'}</Text>
      {phone ? <Button title="Llamar a administración" icon="phone" variant="secondary" size="md" onPress={() => Linking.openURL(`tel:${phone}`)} /> : null}
    </View>
  );
}

/** Details of a payment; the ones without a value are left out. */
export function PaymentDetails({ rows }: { rows: [label: string, value: string | null | undefined][] }) {
  const shown = rows.filter(([, v]) => v);
  return (
    <Card padded={false}>
      {shown.map(([label, value], i) => (
        <View key={label} style={[styles.row, i > 0 && styles.divider]}>
          <Text style={styles.rowLabel}>{label}</Text>
          <Text style={styles.rowValue} selectable>{value}</Text>
        </View>
      ))}
    </Card>
  );
}

const styles = StyleSheet.create({
  box: { padding: 14, borderRadius: radius.lg, backgroundColor: colors.errorLight },
  title: { fontSize: fontSize.base, fontWeight: '700', color: '#B42318' },
  label: { fontSize: fontSize.xs, fontWeight: '700', color: colors.gray600, marginTop: 10 },
  reason: { fontSize: fontSize.base, fontWeight: '700', color: colors.text, marginTop: 1 },
  text: { fontSize: fontSize.base, lineHeight: 21, color: colors.text, marginTop: 1 },
  thumb: { width: 96, height: 96, borderRadius: radius.md, marginTop: 12, backgroundColor: colors.gray100 },
  at: { fontSize: fontSize.sm, color: colors.textMuted, marginTop: 8 },
  call: { gap: 10, marginTop: 14, padding: 14, borderRadius: radius.md, backgroundColor: colors.white },
  row: { flexDirection: 'row', gap: 16, paddingHorizontal: spacing.md, paddingVertical: 12 },
  divider: { borderTopWidth: 1, borderTopColor: colors.gray100 },
  rowLabel: { fontSize: fontSize.base, color: colors.textMuted },
  rowValue: { flex: 1, textAlign: 'right', fontSize: fontSize.base, fontWeight: '600', color: colors.text },
});
