/** One detail of a transfer (CLABE, reference, amount) with its copy button. */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { colors, fonts, fontSize, radius, spacing } from '../lib/theme';

export function PayRow({
  label,
  value,
  mono,
  highlight,
  onCopy,
  copied,
  last,
}: {
  label: string;
  value: string;
  mono?: boolean;
  highlight?: boolean;
  onCopy?: () => void;
  copied?: boolean;
  last?: boolean;
}) {
  return (
    <View style={[styles.payRow, !last && styles.payDivider, highlight && styles.payHighlight]}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.payLabel}>{label}</Text>
        <Text style={[styles.payValue, mono && styles.mono, highlight && { color: colors.primaryDark }]} selectable>{value}</Text>
      </View>
      {onCopy ? (
        <Pressable
          onPress={onCopy}
          style={[styles.copyBtn, copied && { backgroundColor: colors.successLight }]}
          accessibilityRole="button"
          accessibilityLabel={copied ? `${label} copiada` : `Copiar ${label}`}
          hitSlop={4}
        >
          <Feather name={copied ? 'check' : 'copy'} size={16} color={copied ? colors.success : colors.primary} />
          <Text style={[styles.copyText, copied && { color: colors.success }]}>{copied ? 'Copiado' : 'Copiar'}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  payRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: spacing.md, paddingVertical: 12 },
  payDivider: { borderBottomWidth: 1, borderBottomColor: colors.gray100 },
  payHighlight: { backgroundColor: '#F5F8FF', borderBottomLeftRadius: radius.lg, borderBottomRightRadius: radius.lg },
  payLabel: { fontSize: fontSize.xs, color: colors.textMuted, fontWeight: '600' },
  payValue: { fontSize: fontSize.base, color: colors.text, fontWeight: '600', marginTop: 2 },
  mono: { fontFamily: fonts.displayBold, letterSpacing: 1, fontSize: 16 },
  copyBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 40, paddingHorizontal: 12, borderRadius: 10, backgroundColor: colors.primaryLight },
  copyText: { fontSize: fontSize.sm, fontWeight: '700', color: colors.primary },
});
