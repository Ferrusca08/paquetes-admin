/**
 * Resident — Clave del repartidor.
 *
 * Some carriers only hand the package over with a one-time key that the
 * resident gets. Two ways in: the caseta is asking right now (requestId), or
 * the resident leaves the key ready before the package arrives.
 */
import { useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router, useLocalSearchParams } from 'expo-router';
import { generateClient } from 'aws-amplify/api';
import { answerDeliveryKey, deleteDeliveryKey, saveDeliveryKey } from '../../lib/graphql/operations';
import { useDeliveryKeys, type DeliveryKey } from '../../lib/hooks/useDeliveryKeys';
import { COMMON_CARRIERS } from '../../lib/carriers';
import { Done, type DoneInfo } from '../../components/flow';
import { SelectField } from '../../components/SelectField';
import { Button, Card, EmptyState, Field, IconButton, KeyboardAwareScrollView, SkeletonList, haptic } from '../../components/ui';
import { colors, fonts, fontSize, radius, spacing } from '../../lib/theme';

const client = generateClient();
const errMsg = (e: any) => e?.errors?.[0]?.message?.replace(/^.*?:\s*(?=[A-ZÁÉÍÓÚ¿])/, '') || 'Revisa tu conexión e intenta de nuevo.';
const time = (iso: string) => new Date(iso).toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit' });

export default function DeliveryKeyScreen() {
  const { requestId } = useLocalSearchParams<{ requestId?: string }>();
  const { keys, saved, failed, reload } = useDeliveryKeys(true);
  const [carrier, setCarrier] = useState('Amazon');
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'send' | 'ON_MY_WAY' | 'NO_KEY' | null>(null);
  const [done, setDone] = useState<DoneInfo | null>(null);

  const request = requestId ? keys?.find((k) => k.id === requestId) : undefined;
  const leave = () => (router.canGoBack() ? router.back() : router.navigate('/(resident)/(tabs)/packages'));

  const send = async () => {
    if (key.trim().length < 3) {
      setError('Escribe la clave que te mandó la paquetería.');
      return;
    }
    setBusy('send');
    try {
      const r = (await client.graphql({
        query: saveDeliveryKey,
        variables: request ? { requestId: request.id, key: key.trim() } : { carrier, key: key.trim() },
      })) as { data: { saveDeliveryKey: DeliveryKey } };
      setKey('');
      // Sent ahead, but the guard happened to be asking for it already.
      const atDoor = !!r.data.saveDeliveryKey.requestedBy;
      setDone({
        title: atDoor ? 'Clave enviada' : 'Clave guardada',
        text: atDoor
          ? 'La caseta ya la tiene. Te avisaremos cuando registren tu paquete.'
          : `Cuando llegue ${r.data.saveDeliveryKey.carrier}, la caseta la tendrá lista. Se borra al usarla o al terminar el día.`,
        close: { label: 'Listo', onPress: leave },
      });
    } catch (e) {
      haptic('error');
      setError(errMsg(e));
      reload();
    } finally {
      setBusy(null);
    }
  };

  const reply = async (answer: 'ON_MY_WAY' | 'NO_KEY') => {
    if (!request) return;
    setBusy(answer);
    try {
      await client.graphql({ query: answerDeliveryKey, variables: { requestId: request.id, answer } });
      setDone({
        title: answer === 'ON_MY_WAY' ? 'Le avisamos a la caseta' : 'La caseta ya lo sabe',
        text: answer === 'ON_MY_WAY' ? 'Baja en cuanto puedas: el repartidor está esperando.' : 'Es posible que el repartidor no pueda dejar el paquete sin la clave.',
        close: { label: 'Entendido', onPress: leave },
      });
    } catch (e) {
      Alert.alert('No se pudo avisar', errMsg(e));
      reload();
    } finally {
      setBusy(null);
    }
  };

  const remove = (k: DeliveryKey) =>
    Alert.alert('Borrar clave', `La caseta ya no podrá ver tu clave de ${k.carrier}.`, [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: 'Borrar',
        style: 'destructive',
        onPress: async () => {
          try {
            await client.graphql({ query: deleteDeliveryKey, variables: { id: k.id } });
          } catch (e) {
            Alert.alert('No se pudo borrar', errMsg(e));
          }
          reload();
        },
      },
    ]);

  if (requestId && !done && (keys === null || !request || request.status === 'USED')) {
    if (keys === null && !failed) return <View style={styles.pad}><SkeletonList rows={2} /></View>;
    return (
      <View style={styles.center}>
        {failed && keys === null ? (
          <EmptyState icon="wifi-off" title="No pudimos cargar la solicitud" text="Revisa tu conexión e intenta de nuevo." action="Reintentar" onAction={reload} />
        ) : (
          <EmptyState icon="check-circle" title="Ya no hace falta la clave" text="La caseta cerró esta solicitud. Si llegó tu paquete, lo verás en Paquetes." action="Ver mis paquetes" onAction={() => router.navigate('/(resident)/(tabs)/packages')} />
        )}
      </View>
    );
  }

  return (
    <View style={styles.flex}>
      <KeyboardAwareScrollView contentContainerStyle={styles.pad} keyboardShouldPersistTaps="handled">
        {request ? (
          <View>
            <Text style={styles.title}>{request.carrier} está en la caseta</Text>
            <Text style={styles.lead}>El repartidor necesita tu clave para dejar el paquete.</Text>
          </View>
        ) : (
          <View>
            <Text style={styles.title}>¿Esperas un paquete con clave?</Text>
            <Text style={styles.lead}>Déjala aquí y no tendrás que bajar cuando llegue el repartidor.</Text>
          </View>
        )}

        <Card style={{ gap: spacing.md }}>
          {request ? null : (
            <View>
              <Text style={styles.label}>Paquetería</Text>
              <SelectField
                value={carrier}
                options={COMMON_CARRIERS}
                onChange={setCarrier}
                title="Elige la paquetería"
                accessibilityLabel="Paquetería"
                customLabel="¿Otra paquetería?"
                customPlaceholder="Escribe el nombre"
              />
            </View>
          )}
          <Field
            label="Clave del repartidor"
            icon="key"
            value={key}
            onChangeText={(t) => { setKey(t); setError(''); }}
            placeholder="Ej. 482913"
            helper="Búscala en el correo o en la app de la paquetería. No es tu código para recoger."
            error={error}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            maxLength={30}
            autoFocus={!!request}
            returnKeyType="send"
            onSubmitEditing={send}
          />
          <Button title={request ? 'Mandar a la caseta' : 'Guardar clave'} icon={request ? 'send' : 'check'} onPress={send} loading={busy === 'send'} disabled={!!busy} />
        </Card>

        {request ? (
          <View style={{ gap: spacing.sm }}>
            <Button title="Voy para allá" icon="navigation" variant="secondary" onPress={() => reply('ON_MY_WAY')} loading={busy === 'ON_MY_WAY'} disabled={!!busy} />
            <Button title="No la tengo" variant="ghost" onPress={() => reply('NO_KEY')} loading={busy === 'NO_KEY'} disabled={!!busy} />
          </View>
        ) : null}

        {!request && saved.length ? (
          <View style={{ gap: spacing.sm }}>
            <Text style={styles.section}>Claves guardadas</Text>
            {saved.map((k) => (
              <Card key={k.id} style={styles.saved}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.savedCarrier} numberOfLines={1}>{k.carrier}</Text>
                  <Text style={styles.savedKey}>{k.key}</Text>
                  <Text style={styles.savedMeta}>{k.seenBy.length ? `La vio ${k.seenBy.join(', ')}` : 'La caseta aún no la ha pedido'} · se borra a las {time(k.expiresAt)}</Text>
                </View>
                <IconButton icon="trash-2" onPress={() => remove(k)} label={`Borrar clave de ${k.carrier}`} />
              </Card>
            ))}
          </View>
        ) : null}

        <View style={styles.note}>
          <Feather name="lock" size={16} color={colors.textMuted} style={{ marginTop: 2 }} />
          <Text style={styles.noteText}>Solo la ven tu departamento y la caseta, y queda registrado qué guardia la vio.</Text>
        </View>
      </KeyboardAwareScrollView>
      <Done info={done} onClose={() => setDone(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
  center: { flex: 1, justifyContent: 'center', padding: spacing.lg, backgroundColor: colors.background },
  pad: { padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.lg },
  title: { fontFamily: fonts.display, fontSize: 26, lineHeight: 32, color: colors.text, letterSpacing: -0.4 },
  lead: { fontSize: fontSize.base, lineHeight: 22, color: colors.textMuted, marginTop: 6 },
  label: { fontSize: fontSize.sm, fontWeight: '600', color: colors.gray700, marginBottom: 6 },
  section: { fontFamily: fonts.displayBold, fontSize: fontSize.md, color: colors.text },
  saved: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, borderRadius: radius.lg },
  savedCarrier: { fontSize: fontSize.sm, fontWeight: '700', color: colors.textMuted },
  savedKey: { fontFamily: fonts.display, fontSize: 24, lineHeight: 32, color: colors.text, letterSpacing: 2 },
  savedMeta: { fontSize: fontSize.sm, lineHeight: 18, color: colors.textMuted },
  note: { flexDirection: 'row', gap: 10 },
  noteText: { flex: 1, fontSize: fontSize.sm, lineHeight: 20, color: colors.textMuted },
});
