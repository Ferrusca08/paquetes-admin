import { colors } from './theme';

/** How a package reads to the resident, shared by the list and the detail. */

const DAY = 86_400_000;
// Same thresholds as functions/shared/forgotten.ts (first reminder / administration alert).
const LATE_DAYS = 3;
const VERY_LATE_DAYS = 15;

export const isPendingPackage = (p: { status: string }) => p.status === 'RECIBIDO' || p.status === 'NOTIFICADO';

/** Badge for a package that has been waiting in the caseta; null while it is still recent. */
export function packageDelay(createdAt: string) {
  const days = Math.floor((Date.now() - new Date(createdAt).getTime()) / DAY);
  if (!(days >= LATE_DAYS)) return null;
  const late = days >= VERY_LATE_DAYS;
  return {
    label: `${days} días de retraso`,
    color: late ? colors.error : colors.warning,
    bg: late ? colors.errorLight : colors.warningLight,
  };
}

/** Who picked it up. With the code alone the caseta may not write a name down. */
export function packageReceiver(p: { pickedUpByName?: string | null; deliveryMethod?: string | null; residentName?: string | null }) {
  if (p.pickedUpByName) return p.pickedUpByName;
  if ((!p.deliveryMethod || p.deliveryMethod === 'CODE') && p.residentName) return `${p.residentName} (con código)`;
  return null;
}

/** What proved the delivery, in the resident's words. */
export function deliveryProof(method?: string | null): 'Código' | 'Código QR' | 'Firma' {
  if (!method || method === 'CODE') return 'Código';
  return method === 'SHARED' ? 'Código QR' : 'Firma';
}
