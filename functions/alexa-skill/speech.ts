/**
 * Alexa: how things are said and understood. Pure functions, no network, so
 * every phrase can be tested (tests/alexa.test.ts).
 */

const TZ = "America/Mexico_City";

export const normalize = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

/** Text that goes inside SSML/plain speech: names come from the database. */
export const clean = (s: unknown) => String(s ?? "").replace(/[<>&]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/** "a, b y c" */
export function joinEs(xs: string[], last = "y"): string {
  if (xs.length <= 1) return xs[0] ?? "";
  const tail = xs[xs.length - 1];
  const word = last === "y" && /^h?i/i.test(tail) ? "e" : last === "o" && /^h?o/i.test(tail) ? "u" : last;
  const comma = xs.some((x) => x.includes(",")) ? "," : "";
  return `${xs.slice(0, -1).join(", ")}${comma} ${word} ${tail}`;
}

// ─── Money ──────────────────────────────────────────────────────────────────

export function pesos(n: number): string {
  const cents = Math.round(Math.abs(n) * 100);
  const whole = Math.floor(cents / 100), rest = cents % 100;
  return `${whole} ${whole === 1 ? "peso" : "pesos"}${rest ? ` con ${rest} centavos` : ""}`;
}

// ─── Dates ──────────────────────────────────────────────────────────────────

const dayNum = (ymd: string) => Math.round(Date.parse(`${ymd}T00:00:00Z`) / 86_400_000);
export const daysBetween = (from: string, to: string) => dayNum(to) - dayNum(from);

/** "hoy", "mañana", "el sábado" (within a week) or "el 14 de enero". */
export function sayDay(ymd: string, today: string): string {
  const d = daysBetween(today, ymd);
  if (d === 0) return "hoy";
  if (d === 1) return "mañana";
  if (d === -1) return "ayer";
  const date = new Date(`${ymd}T12:00:00Z`);
  const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("es-MX", { timeZone: "UTC", ...o }).format(date);
  if (d > 1 && d < 7) return `el ${fmt({ weekday: "long" })}`;
  return `el ${fmt({ day: "numeric", month: "long" })}`;
}

/** AMAZON.DATE also returns weeks, months and seasons; only a full day can be booked. */
export const isDay = (v?: string | null): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);

// ─── Times ──────────────────────────────────────────────────────────────────

const toMin = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

/** "15:00" → "3 de la tarde"; "12:30" → "12 y media de la tarde" */
export function sayTime(hm: string, withPeriod = true): string {
  const h = Number(hm.slice(0, 2)), m = Number(hm.slice(3, 5));
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const min = m === 0 ? "" : m === 30 ? " y media" : m === 15 ? " y cuarto" : ` y ${m}`;
  const period = h < 5 ? "de la madrugada" : h < 12 ? "de la mañana" : h < 20 ? "de la tarde" : "de la noche";
  return `${h12}${min}${withPeriod ? ` ${period}` : ""}`;
}
const article = (hm: string) => (Number(hm.slice(0, 2)) % 12 === 1 ? "la" : "las");

/** "de 3 a 6 de la tarde", saying the period once when it is clear. */
export function sayRange(start: string, end: string): string {
  const p = (x: string) => sayTime(x).split(" de la ")[1];
  const pm = start >= "12:00" && end > start; // "de 6 a 9 de la noche" needs no more
  return p(start) === p(end) || pm ? `de ${sayTime(start, false)} a ${sayTime(end)}` : `de ${sayTime(start)} a ${sayTime(end)}`;
}
export const atTime = (hm: string) => `a ${article(hm)} ${sayTime(hm)}`;

export interface Slot { inicio: string; fin: string; lugares_libres: number }

const PERIODS: Record<string, [number, number]> = { MO: [5 * 60, 12 * 60], AF: [12 * 60, 18 * 60], EV: [18 * 60, 21 * 60], NI: [19 * 60, 24 * 60] };

export type TimePick =
  | { kind: "slot"; slot: Slot }
  | { kind: "full"; slot: Slot }
  | { kind: "choose"; slots: Slot[] }
  | { kind: "none" };

/**
 * Finds the turn someone means. People say "a las 3", not "de 15 a 18":
 *  - any time inside a turn counts as that turn;
 *  - an hour that doesn't exist in the morning is tried in the afternoon.
 */
export function pickSlot(slots: Slot[], said?: string | null): TimePick {
  const free = slots.filter((s) => s.lugares_libres > 0);
  if (!said) return free.length === 1 ? { kind: "slot", slot: free[0] } : { kind: "choose", slots: free };
  const period = PERIODS[said];
  if (period) {
    const inside = free.filter((s) => toMin(s.inicio) >= period[0] && toMin(s.inicio) < period[1]);
    if (inside.length === 1) return { kind: "slot", slot: inside[0] };
    return inside.length ? { kind: "choose", slots: inside } : { kind: "none" };
  }
  if (!/^\d{2}:\d{2}$/.test(said)) return { kind: "choose", slots: free };
  const t = toMin(said);
  const tries = t < 12 * 60 ? [t, t + 12 * 60] : [t];
  let full: Slot | null = null;
  for (const m of tries) {
    const hit = slots.find((s) => m >= toMin(s.inicio) && m < toMin(s.fin));
    if (hit && hit.lugares_libres > 0) return { kind: "slot", slot: hit };
    if (hit) full ??= hit;
  }
  return full ? { kind: "full", slot: full } : { kind: "none" };
}

/** Amenities without turns: one hour from the time that was said, inside a free range. */
export function pickHour(ranges: Slot[], said?: string | null): TimePick {
  const free = ranges.filter((s) => s.lugares_libres > 0);
  if (!said || !/^\d{2}:\d{2}$/.test(said)) return { kind: "choose", slots: free };
  const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const t = Math.floor(toMin(said) / 30) * 30;
  for (const m of t < 12 * 60 ? [t, t + 12 * 60] : [t]) {
    const hit = free.find((s) => m >= toMin(s.inicio) && m < toMin(s.fin));
    if (hit) return { kind: "slot", slot: { ...hit, inicio: hm(m), fin: hm(Math.min(m + 60, toMin(hit.fin))) } };
  }
  return { kind: "none" };
}

/** "de 12 a 3 de la tarde, o de 6 a 9 de la noche" — at most four, or nobody remembers the first. */
export function saySlots(slots: Slot[]): string {
  const shown = slots.slice(0, 4).map((s) => sayRange(s.inicio, s.fin));
  return joinEs(shown, "o") + (slots.length > 4 ? ", entre otros" : "");
}

// ─── Amenities ──────────────────────────────────────────────────────────────

export interface Amenity { id: string; nombre: string; estado?: string; forma_de_reserva?: string; costo?: number }

const SYNONYMS: [RegExp, string][] = [
  [/\b(piscina|pileta)\b/, "alberca"],
  [/\b(parrilla|parrillero|asadores|barbacoa|bbq)\b/, "asador"],
  [/\b(gym|gimnasio)\b/, "gimnasio"],
  [/\b(salon de eventos|salon de usos multiples|salon social|salon de fiestas)\b/, "salon"],
  [/\b(roof ?garden|roof|azotea|terraza)\b/, "terraza"],
  [/\b(cancha de padel|padel)\b/, "padel"],
  [/\b(cancha de tenis|tenis)\b/, "tenis"],
];
const STOP = new Set(["el", "la", "los", "las", "un", "una", "de", "del", "mi", "para"]);
const canon = (s: string) => SYNONYMS.reduce((t, [re, to]) => t.replace(re, to), normalize(s));
const words = (s: string) => canon(s).split(" ").filter((w) => w && !STOP.has(w));

/** Every amenity that fits what was said, best first ("asador" → Asador 1, Asador 2). */
export function matchAmenities(list: Amenity[], said?: string | null): Amenity[] {
  if (!said) return [];
  const q = words(said);
  if (!q.length) return [];
  const exact = list.filter((a) => canon(a.nombre) === canon(said));
  if (exact.length) return exact;
  return list
    .map((a) => ({ a, hits: q.filter((w) => words(a.nombre).some((x) => x === w || (w.length > 3 && x.startsWith(w)))).length }))
    .filter((x) => x.hits > 0)
    .sort((x, y) => y.hits - x.hits)
    .filter((x, _, all) => x.hits === all[0].hits)
    .map((x) => x.a);
}

// ─── Answers ────────────────────────────────────────────────────────────────

export interface WaitingPackage { paqueteria: string | null; llego: string | null }

export function sayPackages(pending: WaitingPackage[], today: string): string {
  if (!pending.length) return "No tienes paquetes en caseta.";
  const one = (p: WaitingPackage) => `${p.paqueteria ? `de ${clean(p.paqueteria)}` : "sin paquetería"}, que llegó ${p.llego ? sayDay(p.llego, today) : "hace poco"}`;
  const code = "El código para recogerlo está en tu app.";
  if (pending.length === 1) return `Sí, tienes un paquete en caseta ${one(pending[0])}. ${code}`;
  if (pending.length <= 3) return `Tienes ${pending.length} paquetes en caseta: ${joinEs(pending.map((p) => `uno ${one(p)}`))}. Los códigos están en tu app.`;
  const by = new Map<string, number>();
  pending.forEach((p) => { const k = clean(p.paqueteria) || "otra paquetería"; by.set(k, (by.get(k) ?? 0) + 1); });
  return `Tienes ${pending.length} paquetes en caseta: ${joinEs([...by].map(([k, n]) => `${n} de ${k}`))}. Los códigos están en tu app.`;
}

export interface Account {
  saldo_pendiente: number;
  monto_vencido?: number;
  cargos?: { concepto?: string; total: number; pagado: number; estatus: string; vence: string }[];
}

export function sayBalance(acc: Account, today: string): string {
  const b = Number(acc.saldo_pendiente) || 0;
  if (b < 0) return `No debes nada, y tienes ${pesos(b)} a favor.`;
  if (b === 0) return "Estás al corriente. No debes nada.";
  const open = (acc.cargos ?? [])
    .filter((c) => c.estatus !== "PAID" && c.estatus !== "WAIVED" && c.total - c.pagado > 0 && isDay(c.vence))
    .sort((x, y) => x.vence.localeCompare(y.vence));
  const first = open[0];
  const when = !first ? "" : first.vence < today ? ` Venció ${sayDay(first.vence, today)}.` : ` Vence ${sayDay(first.vence, today)}.`;
  const many = open.length > 1 ? `, de ${open.length} cargos` : "";
  return `Debes ${pesos(b)}${many}.${when} Los datos para pagar están en tu app.`;
}

export function todayMx(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
}
