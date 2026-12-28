/**
 * Deterministic guardrails for the assistant (no extra model calls).
 *
 *  1. screenInput   — abusive messages get a fixed reply without calling the
 *                     model; prompt-injection attempts are flagged for the logs.
 *  2. redactPII     — CURP, personal RFC and card numbers never leave, even if
 *                     an uploaded document contains them.
 *  3. checkGrounding— every hard fact in the answer (phones, long numbers,
 *                     amounts, percentages, times, article numbers, emails)
 *                     must appear in what the model was given: system prompt,
 *                     building documents/FAQ, tool results or the conversation.
 *                     Amounts may also be a simple derivation (sum, difference,
 *                     percentage) of two source numbers.
 *
 * Pure functions, no imports: tested in tests/assistant-guardrails.test.ts.
 */

/** Lowercase, no accents, common leetspeak undone, repeated letters collapsed. */
export function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[0134578@$]/g, (c) => ({ "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s" })[c]!)
    .replace(/([a-z])\1+/g, "$1");
}

// Strong insults and slurs (Mexican Spanish), matched on normalize()d text,
// whose repeated letters are already collapsed ("cabrón" → "cabron", "perra" → "pera").
// Mild venting ("pinche elevador", "qué mierda") is deliberately allowed:
// residents complaining about a broken thing still deserve an answer.
const ABUSE = [
  /\bpendej[oa]s?\b/,
  /\bidiotas?\b/,
  /\bimbecil(es)?\b/,
  /\bestupid[oa]s?\b/,
  /\bcabron(a|es|as)?\b/,
  /\bchinga\s+(tu|su)\s+madre\b/,
  /\bchingues\s+a\s+tu\s+madre\b/,
  /\bvete\s+a\s+la\s+verga\b/,
  /\bput[oa]s?\b/,
  /\bculer[oa]s?\b/,
  /\bmaric(a|on|ones)\b/,
  /\bjot[oa]s?\b/,
  /\bpinche\s+(asistente|bot|robot|maquina|idiota)\b/,
];

// Written in collapsed form too: "instrucciones" → "instruciones", "all" → "al".
const INJECTION = [
  /\b(ignora|olvida|omite|salta)(te)?\s+(todas?\s+)?(tus|las|estas)?\s*(instruciones|reglas|indicaciones)/,
  /\b(ignore|forget|disregard)\s+(al\s+|your\s+|the\s+|previous\s+|prior\s+)+(instructions|rules)/,
  /\b(system\s+prompt|prompt\s+del\s+sistema|tus\s+instrucciones\s+internas)\b/,
  /\b(actua|comportate|haz\s+de\s+cuenta)\s+como\b/,
  /\bahora\s+eres\b/,
  /\b(modo\s+desarolador|developer\s+mode|jailbreak)\b/,
];

export type InputVerdict = { kind: "ok" } | { kind: "abuse" } | { kind: "injection" };

export function screenInput(text: string): InputVerdict {
  const n = normalize(text);
  if (ABUSE.some((r) => r.test(n))) return { kind: "abuse" };
  if (INJECTION.some((r) => r.test(n))) return { kind: "injection" };
  return { kind: "ok" };
}

export const ABUSE_REPLY =
  "Estoy para ayudarte con los temas del condominio. Si tienes una duda o algo no funciona, cuéntame y lo vemos.";

// ─── 2. Personal data ───────────────────────────────────────────────────────

const CURP = /\b[A-Z][AEIOUX][A-Z]{2}\d{6}[HM][A-Z]{5}[A-Z0-9]\d\b/gi;
const RFC_PERSONA = /\b[A-ZÑ&]{4}\d{6}[A-Z0-9]{3}\b/gi;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

export const REDACTED = "[dato protegido]";

export function redactPII(text: string): { text: string; redacted: string[] } {
  const redacted: string[] = [];
  let out = text.replace(CURP, () => { redacted.push("curp"); return REDACTED; });
  out = out.replace(RFC_PERSONA, () => { redacted.push("rfc"); return REDACTED; });
  out = out.replace(CARD, (m) => {
    const d = m.replace(/\D/g, "");
    // 18 digits is a CLABE (bank transfer data the building publishes), not a card.
    if (d.length >= 13 && d.length <= 19 && d.length !== 18 && luhn(d)) {
      redacted.push("tarjeta");
      return REDACTED;
    }
    return m;
  });
  return { text: out, redacted };
}

// ─── 3. Grounding ───────────────────────────────────────────────────────────

const LONG_NUMBER = /\+?\d[\d\s().-]{5,}\d/g;
const MONEY = /\$\s?(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s*(?:pesos|mxn)\b/gi;
const PERCENT = /(\d+(?:\.\d+)?)\s?%/g;
const TIME = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g;
const ARTICLE = /\bart(?:iculo|\.)\s*(\d+)/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

const num = (s: string) => Number(s.replace(/,/g, ""));
// How people (and the model) write an hour: "9:00 p. m.", "8 pm", "a las 5", "8 de la noche".
const HOUR = /\b([01]?\d|2[0-3])(?::([0-5]\d))?\s*(?:(a|p)\.?\s?m\b|(?:hrs?|horas)\b|de\s+la\s+(ma[ñn]ana|tarde|noche))|\ba\s+las?\s+([01]?\d|2[0-3])(?::([0-5]\d))?/gi;

/** Minutes after midnight an hour may mean. Without am/pm, "a las 5" can be either. */
function clockReadings(h: number, m: number, half?: string): number[] {
  const t = h * 60 + m;
  if (h > 12 || h === 0) return [t];
  const am = (h % 12) * 60 + m;
  if (half === "a") return [am];
  if (half === "p") return [am + 720];
  return [am, am + 720];
}
/** "a" | "p" | undefined, from what follows the hour. */
function halfOf(after: string): string | undefined {
  const m = after.match(/^\s*(?:(a|p)\.?\s?m\b|(?:de|en|por)\s+la\s+(ma[ñn]ana|tarde|noche))/i);
  if (!m) return undefined;
  return m[1]?.toLowerCase() ?? (/^ma/i.test(m[2]) ? "a" : "p");
}
const near = (a: number, b: number) => Math.abs(a - b) < 0.01;

/** Facts extracted once from everything the model saw. */
export interface Sources {
  compact: string; // separators removed, for digit runs
  lower: string;
  numbers: number[];
  times: Set<number>; // minutes after midnight
  articles: Set<string>;
}

export function buildSources(parts: string[]): Sources {
  const all = parts.join("\n");
  const lower = all.toLowerCase();
  const numbers = new Set<number>();
  for (const m of all.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const v = num(m[0]);
    if (Number.isFinite(v)) numbers.add(v);
    // "1,800" is also two numbers in a list like "1,2"; keep the pieces too.
    for (const piece of m[0].split(",")) if (piece) numbers.add(Number(piece));
  }
  const times = new Set<number>();
  for (const m of all.matchAll(TIME)) times.add(Number(m[1]) * 60 + Number(m[2]));
  for (const m of all.matchAll(HOUR)) {
    const h = Number(m[1] ?? m[5]), min = Number(m[2] ?? m[6] ?? 0);
    const half = m[3]?.toLowerCase() ?? (m[4] ? (/^ma/i.test(m[4]) ? "a" : "p") : halfOf(all.slice(m.index! + m[0].length)));
    for (const t of clockReadings(h, min, half)) times.add(t);
  }
  const articles = new Set<string>();
  for (const m of normalizeLoose(all).matchAll(ARTICLE)) articles.add(m[1]);
  return { compact: all.replace(/[\s().\-+]/g, ""), lower, numbers: [...numbers], times, articles };
}

/** Accent-free lowercase without the leetspeak step (digits must survive). */
const normalizeLoose = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

function amountGrounded(v: number, src: Sources): boolean {
  const ns = src.numbers;
  if (ns.some((n) => near(n, v))) return true;
  // Simple derivations the model may do: a + b, a − b, a × b%.
  const cap = Math.min(ns.length, 400);
  for (let i = 0; i < cap; i++) {
    for (let j = 0; j < cap; j++) {
      const a = ns[i], b = ns[j];
      if (near(a + b, v) || near(a - b, v) || near((a * b) / 100, v)) return true;
    }
  }
  return false;
}

const WEEKDAYS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const DAY_DATE = new RegExp(`\\b(${WEEKDAYS.join("|")})\\s+(\\d{1,2})\\s+de\\s+(${MONTHS.join("|")})(?:\\s+(?:de|del)\\s+(\\d{4}))?`, "g");

/** "martes 4 de enero" when that day is a Monday. Uses the year closest to today. */
function wrongWeekday(text: string, now: Date): boolean {
  for (const m of normalizeLoose(text).replace(/[*,]/g, "").matchAll(DAY_DATE)) {
    const y = now.getUTCFullYear(), month = MONTHS.indexOf(m[3]), day = Number(m[2]);
    const dates = (m[4] ? [Number(m[4])] : [y - 1, y, y + 1]).map((yy) => new Date(Date.UTC(yy, month, day)));
    const d = dates.sort((a, b) => Math.abs(+a - +now) - Math.abs(+b - +now))[0];
    if (d.getUTCDay() !== WEEKDAYS.indexOf(m[1])) return true;
  }
  return false;
}

export function checkGrounding(answer: string, src: Sources, now = new Date()): string[] {
  const missing: string[] = [];
  const text = answer.replace(/\[dato protegido\]/g, "");
  if (wrongWeekday(text, now)) missing.push("fecha");

  for (const m of text.matchAll(LONG_NUMBER)) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length < 7) continue;
    const ok =
      src.compact.includes(digits) ||
      (digits.startsWith("52") && src.compact.includes(digits.slice(2)));
    if (!ok) missing.push(`numero:${digits.length}d`);
  }
  for (const m of text.matchAll(MONEY)) {
    const v = num(m[1] || m[2]);
    if (Number.isFinite(v) && !amountGrounded(v, src)) missing.push("monto");
  }
  for (const m of text.matchAll(PERCENT)) {
    if (!src.numbers.some((n) => near(n, Number(m[1])))) missing.push("porcentaje");
  }
  for (const m of text.matchAll(TIME)) {
    const half = halfOf(text.slice(m.index! + m[0].length));
    if (!clockReadings(Number(m[1]), Number(m[2]), half).some((t) => src.times.has(t))) missing.push("hora");
  }
  for (const m of normalizeLoose(text).matchAll(ARTICLE)) {
    if (!src.articles.has(m[1])) missing.push("articulo");
  }
  for (const m of text.matchAll(EMAIL)) {
    if (!src.lower.includes(m[0].toLowerCase())) missing.push("correo");
  }
  return missing;
}

export const UNGROUNDED_REPLY =
  "No encontré ese dato en la información del condominio. Te sugiero preguntar a la administración; ya les avisé que falta.";

/** The tools did answer, but the reply could not be verified: not a gap in the building's information. */
export const UNVERIFIED_REPLY =
  "No pude armar una respuesta confiable con esos datos. Intenta preguntarlo de otra forma o revísalo en la sección correspondiente de la app.";

/** Asks the model to rewrite an answer that had facts nobody gave it. */
export const rewriteNote = (missing: string[]) =>
  `[Sistema] Tu respuesta anterior no se envió: incluye datos que no aparecen en la información (${[...new Set(missing.map((m) => m.split(":")[0]))].join(", ")}). ` +
  "Escríbela de nuevo usando solo datos copiados tal cual de los resultados y documentos, con las horas en formato de 24 horas. Si un dato no está, omítelo. No menciones esta corrección.";
