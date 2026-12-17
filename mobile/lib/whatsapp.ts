/**
 * WhatsApp notices without the paid API.
 *
 * The caseta phone opens a regular WhatsApp chat (wa.me link) with the message
 * already written; the guard only taps "send". No Meta Business account, no
 * per-message cost. Used for residents who don't have the app (AWS SMS/email
 * are blocked on this account).
 *
 * The guard never sees pickup codes, so messages never include one: residents
 * without the app pick up with an ID and signature.
 */
import { Alert, Linking } from 'react-native';

/** Mexican mobile number → wa.me format (52 + 10 digits), or null if unusable. */
export function waNumber(phone?: string | null): string | null {
  let d = (phone ?? '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 13 && d.startsWith('521')) d = `52${d.slice(3)}`; // old +52 1 mobile prefix
  if (d.length === 10) d = `52${d}`;
  if (d.length === 12 && d.startsWith('52')) return d;
  // Other countries: accept a plausible international number as-is.
  return d.length >= 11 && d.length <= 15 ? d : null;
}

export const hasWhatsApp = (phone?: string | null) => waNumber(phone) !== null;

const firstName = (full?: string | null) => (full ?? '').trim().split(/\s+/)[0] || '';

function joinEs(xs: string[]) {
  return xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`;
}

/** "Hola Erika, te escribe la caseta de Tres Lagos." */
function greeting(name?: string | null, buildingName?: string | null) {
  const n = firstName(name);
  return `Hola${n ? ` ${n}` : ''}, te escribe la caseta de vigilancia${buildingName ? ` de ${buildingName}` : ''}.`;
}

export function packageMessage(o: {
  residentName?: string | null;
  buildingName?: string | null;
  carriers: string[];
  unitLabel?: string | null;
  daysWaiting?: number;
  /** Escalated package: "hoy" or a date like "20 dic" → return warning. */
  returnBy?: string | null;
}) {
  const n = o.carriers.length;
  const counts = new Map<string, number>();
  o.carriers.forEach((c) => counts.set(c || 'Paquete', (counts.get(c || 'Paquete') ?? 0) + 1));
  const what = joinEs([...counts].map(([c, k]) => (k > 1 ? `${k} de ${c}` : c)));
  const waiting = o.daysWaiting && o.daysWaiting >= 2 ? ` desde hace ${o.daysWaiting} días` : '';
  return [
    greeting(o.residentName, o.buildingName),
    `${n === 1 ? 'Tienes un paquete' : `Tienes ${n} paquetes`} (${what}) esperándote en caseta${waiting}${o.unitLabel ? ` para ${o.unitLabel}` : ''}.`,
    ...(o.returnBy
      ? [o.returnBy === 'hoy'
          ? '⚠️ Ya cumplió 30 días: si no pasas hoy, se devolverá a la paquetería.'
          : `⚠️ Si no lo recoges antes del ${o.returnBy}, se devolverá a la paquetería.`]
      : []),
    'Puedes recogerlo con una identificación. ¡Gracias!',
  ].join('\n\n');
}

export function visitMessage(o: { residentName?: string | null; buildingName?: string | null; visitorName: string; unitLabel?: string | null }) {
  return [
    greeting(o.residentName, o.buildingName),
    `${o.visitorName} está en caseta y dice que viene a visitarte${o.unitLabel ? ` (${o.unitLabel})` : ''}.`,
    '¿Le permitimos el acceso? Responde SÍ o NO.',
  ].join('\n\n');
}

/**
 * Open WhatsApp with the message. When the guard comes back, `onSent` lets the
 * screen record the notice (we can't know whether they actually tapped send).
 */
export async function openWhatsApp(phone: string | null | undefined, text: string, onSent?: () => void) {
  const num = waNumber(phone);
  if (!num) {
    Alert.alert('Sin número válido', 'Este residente no tiene un celular registrado. Pide a la administración que lo agregue.');
    return;
  }
  const url = `https://wa.me/${num}?text=${encodeURIComponent(text)}`;
  try {
    await Linking.openURL(url);
  } catch {
    Alert.alert('No se pudo abrir WhatsApp', 'Revisa que WhatsApp esté instalado en este teléfono.');
    return;
  }
  if (onSent) {
    // Shown when the guard returns to the app.
    setTimeout(() => {
      Alert.alert('¿Enviaste el mensaje?', 'Lo marcamos como avisado por WhatsApp.', [
        { text: 'No', style: 'cancel' },
        { text: 'Sí, lo envié', onPress: onSent },
      ]);
    }, 600);
  }
}
