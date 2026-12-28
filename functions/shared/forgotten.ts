/**
 * Packages waiting in the booth — rules shared by the daily reminder job and
 * the guard/admin views. Packages are never returned to the carrier: they stay
 * listed until somebody picks them up.
 *
 *   day  3  → RECORDATORIO: push to the resident, repeated every few days
 *   day 15  → ADMINISTRACION: shows up for the administration (panel) and the
 *             guard as "más de 15 días en caseta"; reminders go on
 */

export const FIRST_REMINDER_DAYS = 3;
export const REMIND_EVERY_DAYS = 4;
export const ADMIN_ALERT_DAYS = 15;

export type ForgottenStage = "NINGUNO" | "RECORDATORIO" | "ADMINISTRACION";

const DAY = 86400_000;

export function daysWaiting(createdAt: string, now = Date.now()): number {
  return Math.max(0, Math.floor((now - Date.parse(createdAt)) / DAY));
}

export function forgottenStage(days: number): ForgottenStage {
  if (days >= ADMIN_ALERT_DAYS) return "ADMINISTRACION";
  if (days >= FIRST_REMINDER_DAYS) return "RECORDATORIO";
  return "NINGUNO";
}

/** Deprecated: only fills ForgottenPackage.returnDate for older app/panel versions. */
export function returnDate(createdAt: string): string {
  const d = new Date(Date.parse(createdAt) + 30 * DAY);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(d);
}

/** Is a resident reminder due today? (first at day 3, then every few days) */
export function reminderDue(days: number, lastReminderAt: string | undefined, now = Date.now()): boolean {
  if (days < FIRST_REMINDER_DAYS) return false;
  if (!lastReminderAt) return true;
  // A little slack so a daily job that runs a few minutes earlier still sends.
  return now - Date.parse(lastReminderAt) >= REMIND_EVERY_DAYS * DAY - 2 * 3600_000;
}
