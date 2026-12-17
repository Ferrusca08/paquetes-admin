/**
 * Dropdown field: looks like an input with a chevron; tapping opens a bottom
 * sheet with the options (big touch rows, check on the selected one). Optionally
 * lets the user type a value that isn't in the list ("Otra…").
 */
import { useState } from 'react';
import { Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { colors, fonts, fontSize, radius, spacing } from '../lib/theme';
import { Button, Field, KeyboardAwareScrollView, PressableScale, useSheetKeyboard } from './ui';

const norm = (s?: string) => (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toUpperCase();

type Props = {
  value: string;
  options: string[];
  onChange: (v: string) => void;
  /** Sheet title, e.g. "Elige la torre". */
  title: string;
  placeholder?: string;
  accessibilityLabel: string;
  /** Allow a free-text value ("Otra paquetería"). */
  customLabel?: string;
  customPlaceholder?: string;
};

export function SelectField({
  value,
  options,
  onChange,
  title,
  placeholder = 'Selecciona…',
  accessibilityLabel,
  customLabel,
  customPlaceholder,
}: Props) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState('');
  const sheetKb = useSheetKeyboard();

  // A value that came from OCR/dictation but isn't in the list still shows up.
  const list = value && !options.some((o) => norm(o) === norm(value)) ? [value, ...options] : options;

  const pick = (v: string) => {
    onChange(v);
    setCustom('');
    setOpen(false);
  };

  return (
    <>
      <TouchableOpacity
        style={[styles.trigger, open && styles.triggerOpen]}
        onPress={() => setOpen(true)}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={`${accessibilityLabel}: ${value || 'sin seleccionar'}`}
        accessibilityHint="Abre la lista de opciones"
      >
        <Text style={[styles.triggerText, !value && styles.placeholder]} numberOfLines={1}>
          {value || placeholder}
        </Text>
        <Feather name="chevron-down" size={20} color={colors.gray500} />
      </TouchableOpacity>

      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <View style={styles.backdrop}>
          <TouchableOpacity style={StyleSheet.absoluteFill} onPress={() => setOpen(false)} accessibilityLabel="Cerrar" />
          <View style={[styles.sheet, sheetKb.sheetStyle]}>
            <View style={styles.grabber} />
            <Text style={styles.title}>{title}</Text>
            <KeyboardAwareScrollView
              keyboardPadding={false}
              keyboardShouldPersistTaps="handled"
              style={{ maxHeight: sheetKb.maxHeight(560) }}
            >
              <View style={styles.list} accessibilityRole="radiogroup">
                {list.map((o) => {
                  const on = norm(o) === norm(value);
                  return (
                    <PressableScale
                      key={o}
                      style={[styles.row, on && styles.rowOn]}
                      onPress={() => pick(o)}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: on }}
                    >
                      <Text style={[styles.rowText, on && styles.rowTextOn]}>{o}</Text>
                      {on && <Feather name="check" size={20} color={colors.primary} />}
                    </PressableScale>
                  );
                })}
              </View>

              {!!customLabel && (
                <>
                  <Field
                    label={customLabel}
                    value={custom}
                    onChangeText={setCustom}
                    placeholder={customPlaceholder}
                    autoCorrect={false}
                    returnKeyType="done"
                    onSubmitEditing={() => custom.trim() && pick(custom.trim())}
                    style={{ marginTop: spacing.md }}
                  />
                  {custom.trim().length > 1 && (
                    <Button title={`Usar "${custom.trim()}"`} icon="check" onPress={() => pick(custom.trim())} style={{ marginTop: spacing.sm }} />
                  )}
                </>
              )}
              <Button title="Cancelar" variant="ghost" onPress={() => setOpen(false)} style={{ marginTop: spacing.sm }} />
            </KeyboardAwareScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  trigger: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm,
    minHeight: 48, backgroundColor: colors.white, borderWidth: 1, borderColor: colors.gray200,
    borderRadius: radius.md, paddingHorizontal: spacing.md,
  },
  triggerOpen: { borderColor: colors.primary },
  triggerText: { flex: 1, fontSize: fontSize.base, color: colors.gray900 },
  placeholder: { color: colors.gray400 },
  backdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.6)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: colors.white, borderTopLeftRadius: 24, borderTopRightRadius: 24,
    padding: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.xl,
  },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: colors.gray200, marginBottom: spacing.md },
  title: { fontFamily: fonts.displayBold, fontSize: fontSize.lg, color: colors.text, marginBottom: spacing.md },
  list: { gap: 8 },
  row: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 52,
    paddingHorizontal: spacing.md, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.gray200, backgroundColor: colors.white,
  },
  rowOn: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
  rowText: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray800 },
  rowTextOn: { color: colors.primaryDark },
});
