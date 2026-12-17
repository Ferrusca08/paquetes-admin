/**
 * Tracking number from a label barcode (read on the phone — no server, no cost).
 *
 * A shipping label usually has several codes (tracking, order, postal code,
 * routing). Each scanned code is normalized and scored; the best candidates
 * are offered to the guard.
 */

export type TrackingCandidate = { tracking: string; carrier?: string; score: number };

const CARRIER_PATTERNS: { re: RegExp; carrier: string; bonus: number }[] = [
  { re: /^TB[AMC]\d{9,13}$/, carrier: 'Amazon', bonus: 40 },
  { re: /^1Z[0-9A-Z]{16}$/, carrier: 'UPS', bonus: 40 },
  { re: /^J{1,2}D\d{9,20}$/, carrier: 'DHL', bonus: 40 },
  { re: /^MEL\d{6,}$|^MLM\d{6,}$/, carrier: 'Mercado Libre', bonus: 30 },
  { re: /^\d{10}$/, carrier: '', bonus: 5 }, // DHL Express / Estafeta short numbers
  { re: /^\d{22}$/, carrier: 'Estafeta', bonus: 10 },
  { re: /^\d{12}$|^\d{15}$/, carrier: '', bonus: 10 }, // FedEx / Paquetexpress style
];

/** Normalize one raw barcode value into a possible tracking number. */
export function normalizeBarcode(raw: string): { tracking: string; carrier?: string } | null {
  let s = (raw ?? '').trim();
  if (!s) return null;

  // Mercado Libre labels: QR with JSON {"id":"44123…","sender_id":…}
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      const id = j.id ?? j.shipment_id ?? j.tracking_number ?? j.tracking;
      if (id) return { tracking: String(id).toUpperCase(), carrier: j.sender_id || j.hash_code ? 'Mercado Libre' : undefined };
    } catch {
      return null;
    }
    return null;
  }

  // Tracking links: take the tracking parameter / last path segment.
  if (/^https?:\/\//i.test(s)) {
    const m = s.match(/(?:tracking(?:number|_number|num|id)?|guia|awb|id)=([0-9A-Z-]{8,40})/i);
    if (!m) return null;
    s = m[1];
  }

  s = s.toUpperCase().replace(/[\s-]/g, '');
  // GS1 / control characters some printers add.
  s = s.replace(/[^0-9A-Z]/g, '');
  // FedEx 34-digit barcode → the tracking number is the last 12 digits.
  if (/^\d{34}$/.test(s) && s.startsWith('96')) return { tracking: s.slice(-12), carrier: 'FedEx' };
  // DHL eCommerce sometimes prefixes the postal routing ("420" + CP + tracking).
  const usps = s.match(/^420\d{5}(\d{20,22})$/);
  if (usps) s = usps[1];

  if (s.length < 8 || s.length > 35) return null; // postal codes, sort codes
  if (!/\d/.test(s)) return null;
  return { tracking: s };
}

function score(t: { tracking: string; carrier?: string }): TrackingCandidate {
  let sc = 10;
  let carrier = t.carrier;
  for (const p of CARRIER_PATTERNS) {
    if (p.re.test(t.tracking)) {
      sc += p.bonus;
      if (!carrier && p.carrier) carrier = p.carrier;
      break;
    }
  }
  if (t.carrier) sc += 30;
  // Mixed letters + digits is typical of tracking numbers.
  if (/[A-Z]/.test(t.tracking) && /\d/.test(t.tracking)) sc += 5;
  // Very long all-digit strings are often routing codes.
  if (/^\d{26,}$/.test(t.tracking)) sc -= 15;
  return { tracking: t.tracking, carrier, score: sc };
}

/** Best tracking candidates from every code seen on the label (best first). */
export function trackingCandidates(raws: string[]): TrackingCandidate[] {
  const seen = new Map<string, TrackingCandidate>();
  for (const r of raws) {
    const n = normalizeBarcode(r);
    if (!n) continue;
    const c = score(n);
    const prev = seen.get(c.tracking);
    if (!prev || prev.score < c.score) seen.set(c.tracking, c);
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}
