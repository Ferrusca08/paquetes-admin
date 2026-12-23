/**
 * What a building pays UrbantIA each month and what it costs in AWS.
 *
 * Prices mirror the public calculator (packtrack-landing assets/site.js,
 * PRICES): if one changes, change both. MXN per month, before IVA.
 */
import type { BuildingPlan, ModuleKey } from "./modules.js";
import type { Usage } from "./usage.js";

type Acct = "res" | "cas" | "adm";
interface Feature { p: number; module: ModuleKey | null }

export const PRICES = {
  res: {
    all: 14, min: 40, volFrom: 301, volDisc: 0.1,
    f: {
      paq: { p: 3, module: "PACKAGES" }, pases: { p: 3, module: "VISITS" }, amen: { p: 2, module: "AMENITIES" },
      avisos: { p: 2, module: "COMMUNITY" }, asam: { p: 2, module: "ASSEMBLIES" }, cuenta: { p: 3, module: "FINANCE" },
      ia: { p: 3, module: "ASSISTANT" },
    } as Record<string, Feature>,
  },
  cas: {
    all: 299,
    f: { paq: { p: 199, module: "PACKAGES" }, vis: { p: 149, module: "VISITS" } } as Record<string, Feature>,
  },
  adm: {
    all: 349, extra: 99,
    f: {
      base: { p: 149, module: null }, fin: { p: 149, module: "FINANCE" }, asam: { p: 79, module: "ASSEMBLIES" },
      ia: { p: 79, module: "ADMIN_ASSISTANT" },
    } as Record<string, Feature>,
  },
};

export interface BillLine { account: Acct; label: string; qty: number; rate: number; amount: number }
export interface Bill { monthly: number; lines: BillLine[]; units: number; billableUnits: number }

const r2 = (n: number) => Math.round(n * 100) / 100;

function rate(a: Acct, mods: ModuleKey[]) {
  const F = PRICES[a].f;
  const on = Object.keys(F).filter((k) => F[k].module === null || mods.includes(F[k].module!));
  const optional = Object.keys(F).filter((k) => F[k].module !== null);
  const list = on.reduce((s, k) => s + F[k].p, 0);
  const allOn = on.length === Object.keys(F).length;
  return { on, any: on.some((k) => optional.includes(k)), allOn, rate: allOn || list >= PRICES[a].all ? PRICES[a].all : list };
}

/**
 * @param units  departments billed (contracted, or counted when not set)
 * @param admins administrator accounts billed (plan seats, or current admins)
 */
export function billFor(plan: BuildingPlan, units: number, admins: number): Bill {
  const lines: BillLine[] = [];
  const res = rate("res", plan.modules);
  if (res.any) {
    const billable = Math.max(units, PRICES.res.min);
    const disc = res.allOn && units >= PRICES.res.volFrom ? PRICES.res.volDisc : 0;
    const rt = r2(res.rate * (1 - disc));
    lines.push({ account: "res", label: `Residentes${disc ? " (10% por volumen)" : ""}`, qty: billable, rate: rt, amount: r2(billable * rt) });
  }
  const cas = rate("cas", plan.modules);
  if (cas.any) {
    const q = Math.max(1, plan.guardStations || 1);
    lines.push({ account: "cas", label: "Caseta", qty: q, rate: cas.rate, amount: r2(q * cas.rate) });
  }
  const adm = rate("adm", plan.modules);
  lines.push({ account: "adm", label: "Administración", qty: 1, rate: adm.rate, amount: adm.rate });
  const extra = Math.max(0, Math.max(1, admins) - 1);
  if (extra) lines.push({ account: "adm", label: "Administradores adicionales", qty: extra, rate: PRICES.adm.extra, amount: extra * PRICES.adm.extra });
  return {
    monthly: r2(lines.reduce((s, l) => s + l.amount, 0)),
    lines,
    units,
    billableUnits: res.any ? Math.max(units, PRICES.res.min) : 0,
  };
}

/**
 * AWS cost attributable to a building, in USD. Estimated from what it used:
 * model tokens (exact counts), label reads, and a small per-event amount for
 * API, Lambda and DynamoDB. Shared infrastructure is not split here; the
 * console shows it from the real bill when Cost Explorer is available.
 *
 * Rates: Amazon Nova 2 Lite through the us. inference profile and
 * Rekognition DetectText, us-east-1. Check the AWS pricing pages if they change.
 */
export const AWS_RATES = {
  aiInputPerM: 0.33,
  aiOutputPerM: 2.75,
  aiCacheReadPerM: 0.0825,
  ocrPerImage: 0.001,
  /** AppSync + Lambda + DynamoDB for one recorded event, roughly 5 requests. */
  perEvent: 0.00003,
};

export interface AwsCost { ai: number; ocr: number; activity: number; total: number }

export function awsCostFor(u: Usage): AwsCost {
  const ai = (u.aiInputTokens * AWS_RATES.aiInputPerM + u.aiOutputTokens * AWS_RATES.aiOutputPerM + u.aiCacheReadTokens * AWS_RATES.aiCacheReadPerM) / 1e6;
  const ocr = u.ocrReads * AWS_RATES.ocrPerImage;
  const events = u.packages + u.visits + u.passes + u.reservations + u.reports + u.announcements + u.pushSent + u.aiQuestions;
  const activity = events * AWS_RATES.perEvent;
  const r4 = (n: number) => Math.round(n * 10000) / 10000;
  return { ai: r4(ai), ocr: r4(ocr), activity: r4(activity), total: r4(ai + ocr + activity) };
}
