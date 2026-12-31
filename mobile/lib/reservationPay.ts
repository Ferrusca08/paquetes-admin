/** Payment of an amenity booking, as the server returns it (see amenities-resolver/payments.ts). */
import { colors } from './theme';

export type ReservationPayment = {
  status: 'PENDING' | 'IN_REVIEW' | 'PAID';
  amount: number;
  bankName?: string | null;
  account?: string | null;
  holder?: string | null;
  concept?: string | null;
  payBy?: string | null;
  sentAt?: string | null;
  receiptUrl?: string | null;
  /** Short reason of the last rejection. */
  note?: string | null;
  phone?: string | null;
  reviewBy?: string | null;
  attempts?: PaymentAttempt[] | null;
  /** The booking no longer exists; this is its history. */
  closed?: 'EXPIRED' | 'CANCELLED' | null;
};
export type PaymentAttempt = {
  result: 'APPROVED' | 'REJECTED';
  receiptUrl?: string | null;
  sentAt?: string | null;
  reviewedAt: string;
  reason?: string | null;
  detail?: string | null;
  auto?: boolean | null;
};

/** What the administration picks when it rejects a receipt; goes in the resident's notice. */
export const REJECT_REASONS = [
  'El monto no corresponde',
  'La imagen no es un comprobante',
  'Datos erróneos en la transferencia',
  'El depósito no aparece en la cuenta',
  'La imagen no se lee bien',
  'El comprobante ya se había usado',
  'Otro motivo',
];
/** Same minimum as the server. */
export const MIN_DETAIL = 10;

export const PAY_STATUS = {
  PENDING: { label: 'Falta pagar', color: colors.warning, bg: colors.warningLight, icon: 'clock' },
  IN_REVIEW: { label: 'Comprobante en revisión', color: colors.primaryDark, bg: colors.primaryLight, icon: 'search' },
  PAID: { label: 'Reserva aprobada', color: colors.success, bg: colors.successLight, icon: 'check' },
} as const;

export const pesos = (n: number) => `$${n.toLocaleString('es-MX', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;

const dayOf = (d: Date) => d.toLocaleDateString('en-CA');
/** "hoy a las 18:00", "mañana a las 17:40", "el sábado a las 09:00" */
export function untilText(iso: string) {
  const d = new Date(iso);
  const hour = `a las ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const day = dayOf(d) === dayOf(new Date()) ? 'hoy' : dayOf(d) === dayOf(new Date(Date.now() + 864e5)) ? 'mañana' : `el ${d.toLocaleDateString('es-MX', { weekday: 'long' })}`;
  return `${day} ${hour}`;
}
/** What the resident is told right after booking. */
export function payNotice(payBy?: string | null) {
  const hoursLeft = payBy ? (new Date(payBy).getTime() - Date.now()) / 36e5 : 24;
  return `Tienes ${hoursLeft > 23 ? 'un día' : `hasta ${untilText(payBy!)}`} para pagar o se liberará el espacio.`;
}

/** 18 digits are a CLABE, 16 a card. */
export const accountLabel = (a: string) => (a.length === 18 ? 'CLABE' : a.length === 16 ? 'Tarjeta' : 'Cuenta');
