/**
 * Amenities that cost: what the resident has to pay, until when, and the photo
 * of the transfer. Kept apart from the building's fees on purpose: the money
 * goes to the account of each amenity and never touches the apartment's balance.
 *
 *   PENDING ──photo──▶ IN_REVIEW ──approved──▶ PAID
 *      ▲                   └──rejected (reason + explanation, RETRY_MS more)──┐
 *      └──────────────────────────────────────────────────────────────────────┘
 *   PENDING past payBy: the booking is dropped and the space is free again.
 *   IN_REVIEW: the countdown stops, it is up to the administration. Past
 *   reviewBy it is approved by itself.
 */
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { BUCKET_NAME } from "../shared/constants.js";
import { ValidationError } from "../shared/errors.js";
import type { AmenityItem, ReservationItem, ReservationPayment, ResidentItem } from "../shared/types.js";
import { generateId } from "../shared/utils.js";

const s3 = new S3Client({});
const EXT: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const MAX_BYTES = 10 * 1024 * 1024;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** More time to pay after a rejected receipt. */
export const RETRY_MS = 12 * HOUR_MS;
/** How long the administration has to review a receipt. */
export const REVIEW_MS = DAY_MS;
/** Longest concept a bank transfer takes. */
const MAX_CONCEPT = 40;

/** Last digit of a CLABE is a checksum: catches a mistyped account before anyone pays into it. */
export function validClabe(clabe: string): boolean {
  if (!/^\d{18}$/.test(clabe)) return false;
  const sum = [...clabe.slice(0, 17)].reduce((t, d, i) => t + ((Number(d) * [3, 7, 1][i % 3]) % 10), 0);
  return (10 - (sum % 10)) % 10 === Number(clabe[17]);
}

type PayFields = Pick<AmenityItem, "requiresPayment" | "price" | "payBank" | "payAccount" | "payHolder" | "payConcept" | "payPhone">;
const text = (v: string | null | undefined) => v?.replace(/\s+/g, " ").trim() || undefined;

/** Cleans what the administrator typed. Untouched fields keep their value. */
export function payFields(input: { [K in keyof PayFields]?: PayFields[K] | null }, old: PayFields = {}): PayFields {
  const pick = <K extends keyof PayFields>(k: K) => (input[k] === undefined ? old[k] : (input[k] ?? undefined)) as PayFields[K];
  return {
    requiresPayment: !!pick("requiresPayment"),
    price: pick("price") == null ? undefined : Math.round(Number(pick("price")) * 100) / 100,
    payBank: text(pick("payBank")),
    payAccount: pick("payAccount")?.replace(/[\s-]/g, "") || undefined,
    payHolder: text(pick("payHolder")),
    payConcept: text(pick("payConcept")),
    payPhone: pick("payPhone")?.replace(/[^\d+]/g, "") || undefined,
  };
}

export function checkPayFields(a: PayFields) {
  if (!a.requiresPayment) return;
  if (!(a.price! > 0) || a.price! > 1_000_000) throw new ValidationError("Escribe cuánto cuesta reservar.");
  if (!a.payAccount || !/^\d{10,18}$/.test(a.payAccount)) throw new ValidationError("La cuenta debe tener entre 10 y 18 dígitos.");
  if (a.payAccount.length === 18 && !validClabe(a.payAccount)) throw new ValidationError("Esa CLABE no es válida. Revisa los 18 dígitos.");
  if (!a.payHolder) throw new ValidationError("Escribe a nombre de quién está la cuenta.");
  if (!a.payBank) throw new ValidationError("Escribe el banco.");
  if (Math.max(a.payHolder.length, a.payBank.length) > 80) throw new ValidationError("El banco o el nombre es demasiado largo.");
  if (!a.payPhone || !/^\+?\d{10,13}$/.test(a.payPhone)) throw new ValidationError("Escribe el teléfono de la administración, con 10 dígitos.");
  if ((a.payConcept?.length ?? 0) > 30) throw new ValidationError("El concepto debe tener 30 letras o menos.");
}

/** Start of a booking as an instant (Mexico City has no daylight saving). */
const startsAt = (r: Pick<ReservationItem, "date" | "startTime">) => Date.parse(`${r.date}T${r.startTime}:00-06:00`);

/** So long from now, but never past the moment it starts (with an hour at least). */
export function deadline(r: Pick<ReservationItem, "date" | "startTime">, from = Date.now(), ms = DAY_MS): string {
  return new Date(Math.min(from + ms, Math.max(startsAt(r), from + HOUR_MS))).toISOString();
}

export function newPayment(a: AmenityItem, resident: ResidentItem, when: Pick<ReservationItem, "date" | "startTime">): ReservationPayment | undefined {
  if (!a.requiresPayment) return undefined;
  // Banks refuse accents and symbols in the concept.
  const plain = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  const unit = plain(resident.unitNumber ?? "");
  const what = plain(a.payConcept || a.name).slice(0, MAX_CONCEPT - unit.length - 1).trim();
  return {
    status: "PENDING",
    amount: a.price!,
    bankName: a.payBank!,
    account: a.payAccount!,
    holder: a.payHolder!,
    concept: [what, unit].filter(Boolean).join(" "),
    payBy: deadline(when),
    ...(a.payPhone ? { phone: a.payPhone } : {}),
  };
}

export const isExpired = (r: ReservationItem, at = new Date().toISOString()) => r.payment?.status === "PENDING" && r.payment.payBy <= at;

/** Nobody reviewed the receipt in time. */
export const reviewOverdue = (r: ReservationItem, at = new Date().toISOString()) =>
  r.payment?.status === "IN_REVIEW" && (r.payment.reviewBy ?? new Date(Date.parse(r.payment.sentAt ?? at) + REVIEW_MS).toISOString()) <= at;

const prefix = (r: ReservationItem) => `receipt/${r.buildingId}/${r.residentId}/amenity-${r.id}-`;

export async function receiptUploadUrl(r: ReservationItem, fileExtension: string) {
  const ext = (fileExtension || "").toLowerCase().replace(".", "");
  if (!EXT[ext]) throw new ValidationError("Formato no permitido. Usa JPG, PNG o WEBP.");
  const uploadKey = `${prefix(r)}${generateId()}.${ext}`;
  return { uploadKey, uploadUrl: await getSignedUrl(s3, new PutObjectCommand({ Bucket: BUCKET_NAME, Key: uploadKey }), { expiresIn: 300 }) };
}

/** The photo belongs to this booking, was really uploaded, and isn't huge. */
export async function checkReceipt(r: ReservationItem, key: string) {
  const ext = key?.split(".").pop()?.toLowerCase() || "";
  if (!key?.startsWith(prefix(r)) || key.includes("..") || !EXT[ext]) throw new ValidationError("No reconocemos la foto del comprobante. Súbela de nuevo.");
  let size = 0;
  try {
    size = (await s3.send(new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: key }))).ContentLength ?? 0;
  } catch {
    throw new ValidationError("No encontramos la foto del comprobante. Intenta subirla de nuevo.");
  }
  if (size <= 0 || size > MAX_BYTES) {
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key })).catch(() => undefined);
    throw new ValidationError("La foto debe pesar menos de 10 MB.");
  }
}

const photoUrl = async (key?: string) =>
  key
    ? getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key, ResponseContentType: EXT[key.split(".").pop() || "jpg"] || "image/jpeg" }), { expiresIn: 900 })
    : null;

/** `full`: its resident and the administration; guards only see whether it is paid. */
export async function paymentOut(r: ReservationItem, full: boolean) {
  const p = r.payment;
  if (!p) return null;
  if (!full) return { status: p.status, amount: p.amount };
  const { s3Key, reviewedBy: _by, attempts = [], ...rest } = p;
  return {
    ...rest,
    receiptUrl: await photoUrl(s3Key),
    attempts: await Promise.all(attempts.map(async ({ s3Key: key, ...a }) => ({ ...a, receiptUrl: await photoUrl(key) }))),
  };
}
