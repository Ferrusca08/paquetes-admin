/**
 * Pure label parsing (no AWS calls) — turns Rekognition DetectText output into the
 * five fields the guard confirms on the register screen:
 *
 *   Torre · Departamento · Número de guía · Destinatario · Paquetería
 *
 * Real labels are photographed tilted and partly covered by handwriting, so
 * Rekognition often returns each word of the address as its own "LINE" in random
 * order. We rebuild reading-order lines from WORD geometry (de-skewed), then parse.
 */
import type { TextDetection } from "@aws-sdk/client-rekognition";

// ─── Text helpers ────────────────────────────────────────────────────────────

export const norm = (s?: string | null) =>
  (s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .trim();

const tokenize = (s: string) => norm(s).split(/[^0-9A-ZÑ]+/).filter(Boolean);

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const d = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[n];
}

function capitalizeWords(text: string): string {
  return text.toLowerCase().replace(/(?:^|\s)\S/g, (c) => c.toUpperCase());
}

// ─── 1. Rebuild reading-order lines from word geometry ───────────────────────

/**
 * Groups WORD detections into lines. Estimates the page skew from the words' top
 * edges and shears it away (works in normalized coordinates, no image size
 * needed), then clusters words whose corrected centers share a row.
 */
export function rebuildLines(dets: TextDetection[]): string[] {
  const words = dets
    .filter((d) => d.Type === "WORD" && d.DetectedText && d.Geometry?.Polygon?.length === 4 && (d.Confidence ?? 0) >= 50)
    .map((d) => {
      const p = d.Geometry!.Polygon!;
      const cx = p.reduce((s, q) => s + (q.X ?? 0), 0) / 4;
      const cy = p.reduce((s, q) => s + (q.Y ?? 0), 0) / 4;
      const dx = (p[1].X ?? 0) - (p[0].X ?? 0);
      const dy = (p[1].Y ?? 0) - (p[0].Y ?? 0);
      return {
        text: d.DetectedText!,
        cx,
        cy,
        h: d.Geometry!.BoundingBox?.Height ?? 0.01,
        w: d.Geometry!.BoundingBox?.Width ?? 0,
        slope: Math.abs(dx) > 1e-6 ? dy / dx : 0,
      };
    });

  if (!words.length) {
    // Fall back to Rekognition's own lines.
    return dets.filter((d) => d.Type === "LINE" && d.DetectedText).map((d) => d.DetectedText!);
  }

  // Median slope of reasonably wide words = page skew.
  const slopes = words.filter((w) => w.w > 0.03).map((w) => w.slope).sort((a, b) => a - b);
  const m = slopes.length ? slopes[Math.floor(slopes.length / 2)] : 0;

  const items = words.map((w) => ({ ...w, ry: w.cy - m * w.cx })).sort((a, b) => a.ry - b.ry);
  const rows: { ry: number; h: number; words: typeof items }[] = [];
  for (const it of items) {
    const row = rows.find((r) => Math.abs(r.ry - it.ry) < 0.5 * Math.min(r.h, it.h));
    if (row) {
      row.words.push(it);
      row.ry = row.words.reduce((s, w) => s + w.ry, 0) / row.words.length;
    } else {
      rows.push({ ry: it.ry, h: it.h, words: [it] });
    }
  }
  return rows
    .sort((a, b) => a.ry - b.ry)
    .map((r) => r.words.sort((a, b) => a.cx - b.cx).map((w) => w.text).join(" "));
}

// ─── 2. Paquetería + número de guía ──────────────────────────────────────────

interface Carrier {
  name: string;
  /** Words printed on the label. */
  keywords: RegExp;
  /** Guía format. Also used to infer the carrier when the label has no logo text. */
  tracking?: RegExp;
}

const CARRIERS: Carrier[] = [
  // Amazon México labels often don't say "Amazon": guía TBA/TBM/TBC… + station codes (MEX1, DXX1).
  { name: "Amazon", keywords: /\bamazon\b|\bamzn\b|\bamazon\s*logistics\b/i, tracking: /\b(TB[A-Z]\d{9,14}(?:US)?)\b/i },
  { name: "Mercado Libre", keywords: /\bmercado\s*(env[ií]os|libre)\b|\bmeli\b|\bmercadolibre\b/i, tracking: /\b(4\d{10})\b/ },
  { name: "DHL", keywords: /\bdhl\b/i, tracking: /\b(JJD\d{10,20}|\d{10})\b/i },
  { name: "FedEx", keywords: /\bfedex\b/i, tracking: /\b(\d{12}|\d{15}|96\d{20})\b/ },
  { name: "UPS", keywords: /\bups\b/i, tracking: /\b(1Z[A-Z0-9]{16})\b/i },
  { name: "Estafeta", keywords: /\bestafeta\b/i, tracking: /\b(\d{22}|\d{10})\b/ },
  { name: "Paquetexpress", keywords: /\bpaquete\s*express\b|\bpaquetexpress\b/i },
  { name: "99 Minutos", keywords: /\b99\s*minutos\b/i },
  { name: "J&T Express", keywords: /\bj\s*&\s*t\b|\bjtexpress\b/i, tracking: /\b(JMX\d{9,15})\b/i },
  { name: "iMile", keywords: /\bimile\b/i, tracking: /\b(\d{13})\b/ },
  { name: "Moova", keywords: /\bmoova\b/i, tracking: /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i },
  { name: "Correos de México", keywords: /\bcorreos de m[eé]xico\b|\bsepomex\b|\bmexpost\b/i, tracking: /\b([A-Z]{2}\d{9}MX)\b/i },
  { name: "USPS", keywords: /\busps\b|united states postal/i, tracking: /\b(9[2-4]\d{20})\b/ },
  { name: "Sendex", keywords: /\bsendex\b/i },
  { name: "Redpack", keywords: /\bredpack\b/i },
];

// Amazon fulfilment / delivery-station codes printed on the top band.
const AMAZON_STATION = /\b(MEX\d|DXX\d|DMX\d|TLC\d|QRO\d|GDL\d|MTY\d)\b/;

const GUIA_LABEL =
  /(?:n[uú]m(?:ero)?\.?\s*de\s*gu[ií]a|no\.?\s*de\s*gu[ií]a|gu[ií]a|tracking(?:\s*(?:no|number|#))?|rastreo|awb|n[uú]mero\s*de\s*env[ií]o)\s*[:#.]?\s*([A-Z0-9][A-Z0-9-]{7,34})/i;

/** Looks like a guía: long, mostly digits, maybe a letter prefix. */
function guiaScore(tok: string, aloneOnLine: boolean): number {
  const t = tok.replace(/-/g, "");
  if (t.length < 10 || t.length > 34) return 0;
  const digits = (t.match(/\d/g) || []).length;
  if (digits < 8) return 0;
  if (/^\d{10}$/.test(t)) return 0.5; // could be a phone number
  let s = 1;
  if (aloneOnLine) s += 3; // guías sit alone under the barcode
  if (/[A-Z]/i.test(t) && /\d/.test(t)) s += 1;
  if (t.length >= 12) s += 1;
  return s;
}

export function extractCarrierAndGuia(lines: string[]): { carrier: string | null; guia: string | null } {
  const text = lines.join("\n");
  const compact = text.replace(/[ \t]/g, "");

  let carrier: Carrier | undefined = CARRIERS.find((c) => c.keywords.test(text));
  let guia: string | null = null;

  // a) Carrier-specific guía format
  if (carrier?.tracking) guia = (text.match(carrier.tracking) || compact.match(carrier.tracking))?.[1] ?? null;

  // b) Explicitly labeled: "Guía: 1234…", "Tracking #…"
  if (!guia) guia = text.match(GUIA_LABEL)?.[1] ?? null;

  // c) Known formats without the carrier name on the label (infers the carrier too)
  if (!guia) {
    for (const c of CARRIERS) {
      if (!c.tracking || ["FedEx", "DHL", "Estafeta", "Mercado Libre", "iMile"].includes(c.name)) continue; // too generic alone
      const m = text.match(c.tracking);
      if (m) {
        guia = m[1];
        carrier = carrier ?? c;
        break;
      }
    }
  }

  // d) Best-looking long code on the label
  if (!guia) {
    let best = { tok: "", s: 0 };
    for (const line of lines) {
      const toks = line.split(/\s+/).filter(Boolean);
      for (const tok of toks) {
        const clean = tok.replace(/[^A-Z0-9-]/gi, "");
        const s = guiaScore(clean, toks.length === 1);
        if (s > best.s) best = { tok: clean, s };
      }
    }
    if (best.s >= 2) guia = best.tok;
  }

  if (!carrier && AMAZON_STATION.test(text)) carrier = CARRIERS[0];

  return { carrier: carrier?.name ?? null, guia: guia ? guia.toUpperCase() : null };
}

// ─── 3. Torre + departamento ─────────────────────────────────────────────────

const UNIT_KW = String.raw`(?:depto|dpto|dpt|depa|dep|depart(?:amento)?|apto|apt|unidad|interior|int)`;
const LOC_CONNECTORS = new Set([
  "TORRE", "TOWER", "EDIFICIO", "EDIF", "ED", "DEPTO", "DPTO", "DPT", "DEPA", "DEP",
  "DEPARTAMENTO", "APTO", "APT", "APARTAMENTO", "INT", "INTERIOR", "UNIDAD", "NO", "NUM", "NUMERO", "N",
]);
const NOT_TOWER = /^(calle|av|ave|avenida|col|colonia|blvd|privada|priv|mz|lt|lote|manzana|numero|num|no|ext|exterior|cp|edificio|edif|torre|mexico|ciudad)$/i;

function tokenIsTower(tok: string, tower: string): boolean {
  if (tok === tower) return true;
  if (tok.length < 4 || tower.length < 4) return false;
  if (tower.startsWith(tok) && tok.length >= 5) return true;
  const fixed = tok.replace(/0/g, "O").replace(/1/g, "I");
  if (fixed === tower) return true;
  return 1 - levenshtein(fixed, tower) / Math.max(fixed.length, tower.length) >= 0.75;
}

/**
 * Finds "<torre> <depto>" written together using the building's REAL tower names:
 * "Torre Dublin, Depto. 1003", "Dublin 1003", "Depto 1003 Torre Dublin", "DUBLIN-1003".
 */
function findKnownTowerUnit(lines: string[], towerNames: string[]): { tower: string; unit: string } | null {
  for (const line of lines) {
    const toks = tokenize(line);
    for (const name of towerNames) {
      const tower = norm(name).replace(/^TORRE\s+/, "");
      const parts = tower.split(/[^0-9A-ZÑ]+/).filter(Boolean);
      if (!parts.length) continue;
      const glued = parts.join("");
      const k = parts.length;
      for (let i = 0; i < toks.length; i++) {
        const here = k === 1 ? toks[i] : toks.slice(i, i + k).join("");
        // glued "DUBLIN1003"
        const g = toks[i].match(new RegExp(`^${glued}(\\d{1,5}[A-Z]?)$`));
        if (g) return { tower: name, unit: g[1] };
        if (!tokenIsTower(here, glued)) continue;
        // tower → unit
        for (let j = i + k, gap = 0; j < toks.length && gap <= 3; j++) {
          if (/^\d{1,5}[A-Z]?$/.test(toks[j])) return { tower: name, unit: toks[j] };
          if (!LOC_CONNECTORS.has(toks[j])) break;
          gap++;
        }
        // unit → tower ("Depto 1003, Torre Dublin")
        for (let j = i - 1, gap = 0; j >= 0 && gap <= 3; j--) {
          if (/^\d{1,5}[A-Z]?$/.test(toks[j]) && j > 0 && LOC_CONNECTORS.has(toks[j - 1])) return { tower: name, unit: toks[j] };
          if (!LOC_CONNECTORS.has(toks[j])) break;
          gap++;
        }
      }
    }
  }
  return null;
}

/** Generic fallback when the tower isn't one we know: needs "Torre" or a unit keyword. */
function findGenericTowerUnit(text: string): { tower: string | null; unit: string | null } {
  let tower: string | null = null;
  let unit: string | null = null;
  const pairRe = new RegExp(
    String.raw`(?:\btorre\s+)?\b([a-záéíóúñ]{3,})\s*[,.\-:]?\s*(?:${UNIT_KW}\.?\s*)?#?\s*([0-9]{2,5}[a-z]?)\b`,
    "gi",
  );
  const kwRe = new RegExp(String.raw`\btorre\b|\b${UNIT_KW}\b`, "i");
  for (const m of text.matchAll(pairRe)) {
    if (NOT_TOWER.test(m[1]) || new RegExp(String.raw`^${UNIT_KW}$`, "i").test(m[1])) continue;
    if (!kwRe.test(m[0])) continue;
    tower = capitalizeWords(m[1]);
    unit = m[2].toUpperCase();
    break;
  }
  if (!unit) {
    const u = text.match(new RegExp(String.raw`\b${UNIT_KW}\.?\s*#?\s*([0-9]{1,5}[a-z]?)`, "i"));
    if (u) unit = u[1].toUpperCase();
  }
  if (!tower) {
    const t = text.match(/\btorre\s+([a-záéíóúñ0-9]+)/i);
    if (t && !NOT_TOWER.test(t[1])) tower = capitalizeWords(t[1]);
  }
  return { tower, unit };
}

export function extractTowerUnit(lines: string[], towerNames: string[]): { tower: string | null; unit: string | null } {
  const known = findKnownTowerUnit(lines, towerNames);
  if (known) return known;
  const generic = findGenericTowerUnit(lines.join("\n"));
  // Map a generic "Torre Dubln" to the real tower name when it's close enough.
  if (generic.tower && towerNames.length) {
    const t = norm(generic.tower);
    const hit = towerNames.find((n) => tokenIsTower(t, norm(n).replace(/^TORRE\s+/, "")));
    if (hit) generic.tower = hit;
  }
  return generic;
}

// ─── 4. Destinatario ─────────────────────────────────────────────────────────

const DELIVERY_PREFIXES = [
  /^(?:ship\s+)?to\s*:?\s*(.*)$/i,
  /^deliver(?:ed)?\s+to\s*:?\s*(.*)$/i,
  /^recipient\s*:?\s*(.*)$/i,
  /^attn[.:\s]*(.*)$/i,
  /^destinatario\s*:?\s*(.*)$/i,
  /^(?:entregar\s+a|enviar\s+a|para|cliente)\s*:\s*(.*)$/i,
];
const NOT_NAME = /\b(torre|depto|dpto|calle|avenida|colonia|col|mexico|méxico|ciudad|cdmx|intento|entrega|lbs|kg|remitente|from|envio|envío|guia|guía|amazon|paquete)\b/i;

function looksLikeName(text: string, minWords = 2): boolean {
  const words = text.trim().split(/\s+/);
  if (words.length < minWords || words.length > 6) return false;
  if (NOT_NAME.test(text)) return false;
  return words.every((w) => /^[A-Za-záéíóúÁÉÍÓÚñÑüÜ.,'-]+$/.test(w)) && text.replace(/[^A-Za-zÁ-ú]/g, "").length >= 3;
}

const ADDRESS_LINE = new RegExp(String.raw`\btorre\b|\b${UNIT_KW}\b|\bcalle\b|\bav(?:enida)?\b\.?|\bcol(?:onia)?\b\.?|#\s*\d|[a-záéíóúñ]+\s+\d{1,5},`, "i");

export function extractRecipient(lines: string[], towerHint?: string | null): string | null {
  // a) Explicit "Para:", "Destinatario:", "Ship to:"
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    for (const p of DELIVERY_PREFIXES) {
      const m = p.exec(line);
      if (!m) continue;
      if (m[1]?.trim() && looksLikeName(m[1].trim(), 1)) return capitalizeWords(m[1].trim());
      const next = lines[i + 1]?.trim();
      if (next && looksLikeName(next, 1)) return capitalizeWords(next);
    }
  }
  // b) The line right above the street address (Amazon, Mercado Libre, DHL layouts)
  const hint = towerHint ? norm(towerHint) : "";
  const addr = lines.findIndex((l) => ADDRESS_LINE.test(l) || (!!hint && norm(l).includes(hint)));
  for (let i = addr - 1; i >= Math.max(0, addr - 2); i--) {
    const cand = lines[i]?.replace(/^\W+/, "").trim();
    if (cand && looksLikeName(cand, 1)) return capitalizeWords(cand);
  }
  return null;
}

// ─── All together ────────────────────────────────────────────────────────────

export interface ParsedLabel {
  suggestedTowerName: string | null;
  suggestedUnitNumber: string | null;
  suggestedTrackingNumber: string | null;
  suggestedName: string | null;
  suggestedCarrier: string | null;
  rawText: string;
}

export function parseLabel(dets: TextDetection[], towerNames: string[]): ParsedLabel {
  const lines = rebuildLines(dets);
  const { tower, unit } = extractTowerUnit(lines, towerNames);
  const { carrier, guia } = extractCarrierAndGuia(lines);
  return {
    suggestedTowerName: tower,
    suggestedUnitNumber: unit,
    suggestedTrackingNumber: guia,
    suggestedName: extractRecipient(lines, tower),
    suggestedCarrier: carrier,
    rawText: lines.join("\n"),
  };
}
