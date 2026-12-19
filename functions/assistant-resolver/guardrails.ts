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

export function checkGrounding(answer: string, src: Sources): string[] {
  const missing: string[] = [];
  const text = answer.replace(/\[dato protegido\]/g, "");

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
    if (!src.times.has(Number(m[1]) * 60 + Number(m[2]))) missing.push("hora");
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
