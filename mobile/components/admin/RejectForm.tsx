/** Why a receipt is rejected: a reason from the list and its explanation, both required. */
import { StyleSheet, Text, TextInput } from 'react-native';
import { MIN_DETAIL, REJECT_REASONS } from '../../lib/reservationPay';
import { colors, fontSize, radius, spacing } from '../../lib/theme';
import { SelectField } from '../SelectField';

export type Why = { reason: string; detail: string };
export const NO_WHY: Why = { reason: '', detail: '' };
export const whyReady = (w: Why) => !!w.reason && w.detail.trim().length >= MIN_DETAIL;

export function RejectForm({ why, onChange, hint }: { why: Why; onChange: (w: Why) => void; hint: string }) {
  return (
    <>
      <Text style={[styles.label, { marginTop: 0 }]}>¿Por qué lo rechazas?</Text>
      <SelectField value={why.reason} options={REJECT_REASONS} onChange={(reason) => onChange({ ...why, reason })} title="Motivo del rechazo" placeholder="Elige el motivo" accessibilityLabel="Motivo del rechazo" />
      <Text style={styles.label}>Explícale con más detalle</Text>
      <TextInput value={why.detail} onChangeText={(detail) => onChange({ ...why, detail })} multiline placeholder="Ej. Transferiste $1,000 y son $1,500. Faltan $500." placeholderTextColor={colors.gray400} style={styles.input} maxLength={500} accessibilityLabel="Explicación del rechazo" />
      <Text style={styles.hint}>El residente recibe el motivo en una notificación y lee la explicación en su historial. {hint}</Text>
    </>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: fontSize.sm + 1, fontWeight: '600', color: colors.gray700, marginTop: spacing.md, marginBottom: 6 },
  input: { borderWidth: 1.5, borderColor: colors.gray200, borderRadius: radius.md, paddingHorizontal: 14, paddingTop: 12, minHeight: 96, textAlignVertical: 'top', fontSize: fontSize.base, color: colors.text },
  hint: { fontSize: fontSize.base, lineHeight: 21, color: colors.gray600, marginTop: spacing.sm },
});
