/**
 * Resident — "Mi hogar": people who live in the unit (partner, family,
 * roommate…). Their names are used when the guard scans a package label (OCR)
 * or dictates it, so a package addressed to them is matched to this resident
 * and the notification arrives here.
 */
import { useCallback, useState } from 'react';
import { View, Text, StyleSheet, Alert, Pressable, ActivityIndicator } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { generateClient } from 'aws-amplify/api';
import { listMyHousehold, addHouseholdMember, removeHouseholdMember } from '../../lib/graphql/operations';
import {
  Button,
  Card,
  Chip,
  EmptyState,
  FadeIn,
  Field,
  IconBubble,
  KeyboardAwareScrollView,
  SectionHeader,
  haptic,
  useTabBarSpace,
} from '../../components/ui';
import { colors, fontSize, radius, spacing } from '../../lib/theme';

type Member = { id: string; fullName: string; relation?: string | null };

const RELATIONS = [
  { value: 'PAREJA', label: 'Pareja', icon: 'heart' as const },
  { value: 'FAMILIA', label: 'Familia', icon: 'home' as const },
  { value: 'ROOMIE', label: 'Roomie', icon: 'users' as const },
  { value: 'OTRO', label: 'Otro', icon: 'user' as const },
];
const relationLabel = (r?: string | null) => RELATIONS.find((x) => x.value === r)?.label ?? r ?? '';

const client = generateClient();

const errMsg = (e: any, fallback: string) =>
  e?.errors?.[0]?.message?.replace(/^.*?:\s*(?=[A-ZÁÉÍÓÚ])/, '') || fallback;

export default function HouseholdScreen() {
  const tabSpace = useTabBarSpace();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [name, setName] = useState('');
  const [relation, setRelation] = useState('FAMILIA');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = (await client.graphql({ query: listMyHousehold })) as { data: { listMyHousehold: Member[] } };
      setMembers(r.data.listMyHousehold);
    } catch {
      setMembers((m) => m ?? []);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const add = async () => {
    const n = name.replace(/\s+/g, ' ').trim();
    if (n.length < 3) {
      Alert.alert('Falta el nombre', 'Escribe su nombre completo, como aparece en sus paquetes.');
      return;
    }
    setSaving(true);
    try {
      const r = (await client.graphql({
        query: addHouseholdMember,
        variables: { input: { fullName: n, relation } },
      })) as { data: { addHouseholdMember: Member } };
      haptic('success');
      setMembers((m) => [...(m ?? []), r.data.addHouseholdMember]);
      setName('');
    } catch (e) {
      Alert.alert('No se pudo agregar', errMsg(e, 'Intenta de nuevo.'));
    } finally {
      setSaving(false);
    }
  };

  const remove = (m: Member) => {
    Alert.alert('Quitar persona', `¿Quitar a ${m.fullName}? Sus paquetes ya no se reconocerán como tuyos.`, [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: 'Quitar',
        style: 'destructive',
        onPress: async () => {
          setRemoving(m.id);
          try {
            await client.graphql({ query: removeHouseholdMember, variables: { id: m.id } });
            setMembers((list) => (list ?? []).filter((x) => x.id !== m.id));
          } catch (e) {
            Alert.alert('Error', errMsg(e, 'No se pudo quitar.'));
          } finally {
            setRemoving(null);
          }
        },
      },
    ]);
  };

  return (
    <KeyboardAwareScrollView style={styles.container} contentContainerStyle={[styles.content, { paddingBottom: tabSpace }]}>
      <FadeIn>
        <View style={styles.intro}>
          <IconBubble icon="package" color="#0E7490" bg="#E0F5F9" size={44} />
          <Text style={styles.introText}>
            Agrega a las personas que viven contigo. Cuando llegue un paquete a su nombre, el guardia lo
            reconoce al escanear la etiqueta y te avisamos a ti.
          </Text>
        </View>
      </FadeIn>

      <SectionHeader title="Viven conmigo" />
      {members === null ? (
        <ActivityIndicator color={colors.primary} style={{ marginVertical: spacing.lg }} />
      ) : members.length === 0 ? (
        <EmptyState icon="users" title="Aún no agregas a nadie" text="Tu pareja, familiares o roomies." />
      ) : (
        <Card padded={false}>
          {members.map((m, i) => (
            <View key={m.id} style={[styles.row, i > 0 && styles.rowBorder]}>
              <View style={styles.avatar}>
                <Text style={styles.avatarText}>{m.fullName.trim()[0]?.toUpperCase()}</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.name}>{m.fullName}</Text>
                {!!m.relation && <Text style={styles.relation}>{relationLabel(m.relation)}</Text>}
              </View>
              <Pressable
                onPress={() => remove(m)}
                disabled={removing === m.id}
                hitSlop={8}
                style={styles.removeBtn}
                accessibilityRole="button"
                accessibilityLabel={`Quitar a ${m.fullName}`}
              >
                {removing === m.id ? (
                  <ActivityIndicator size="small" color={colors.gray400} />
                ) : (
                  <Feather name="trash-2" size={18} color={colors.gray400} />
                )}
              </Pressable>
            </View>
          ))}
        </Card>
      )}

      <SectionHeader title="Agregar persona" />
      <Card>
        <Field
          label="Nombre completo"
          helper="Como aparece en sus paquetes (nombre y apellidos)."
          icon="user"
          value={name}
          onChangeText={setName}
          placeholder="Ej. Ana Martínez Soto"
          autoCapitalize="words"
          autoCorrect={false}
          returnKeyType="done"
          onSubmitEditing={add}
        />
        <Text style={styles.label}>Relación</Text>
        <View style={styles.chips}>
          {RELATIONS.map((r) => (
            <Chip key={r.value} label={r.label} icon={r.icon} selected={relation === r.value} onPress={() => setRelation(r.value)} />
          ))}
        </View>
        <Button title="Agregar" icon="user-plus" onPress={add} loading={saving} disabled={name.trim().length < 3} style={{ marginTop: spacing.md }} />
      </Card>
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.md, gap: spacing.xs },
  intro: {
    flexDirection: 'row',
    gap: spacing.md,
    alignItems: 'center',
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: spacing.md,
  },
  introText: { flex: 1, fontSize: fontSize.sm, color: colors.gray600, lineHeight: 20 },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.md, minHeight: 64 },
  rowBorder: { borderTopWidth: 1, borderTopColor: colors.gray100 },
  avatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { color: colors.primaryDark, fontWeight: '700', fontSize: fontSize.md },
  name: { fontSize: fontSize.base, fontWeight: '600', color: colors.gray900 },
  relation: { fontSize: fontSize.sm, color: colors.gray500, marginTop: 1 },
  removeBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginTop: spacing.md, marginBottom: spacing.sm },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
});
