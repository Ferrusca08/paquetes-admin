/**
 * Assistant tools.
 *
 * Every tool calls the existing resolver Lambdas with the resident's own
 * identity, so the assistant can never see or do more than the resident can in
 * the app: the same authorization (shared/authz.ts) and validations apply.
 *
 * Read tools run immediately. Action tools only PROPOSE: they validate the
 * request, build a summary from real data (not from the model's words) and
 * return a pending action. Nothing changes until the resident taps Confirmar
 * (resolveAssistantAction), which then runs the real mutation.
 */
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { randomUUID } from "node:crypto";
import type { AppSyncResolverEvent } from "../shared/types.js";

const lambda = new LambdaClient({});
const PREFIX = process.env.FUNCTION_PREFIX || "";
const TZ = "America/Mexico_City";

export interface Me {
  buildingId: string;
  residentId: string;
  unitId: string;
  unitNumber?: string | null;
  towerName?: string | null;
  fullName: string;
}

type Ok<T = any> = { ok: true; data: T } | { ok: false; message: string };

/** Invoke another resolver Lambda as the same caller (identity forwarded as-is). */
export async function invokeAs(
  event: AppSyncResolverEvent<any>,
  fn: string,
  field: string,
  args: Record<string, unknown>,
  parent: "Query" | "Mutation" = "Query",
): Promise<Ok> {
  const payload = {
    info: { fieldName: field, parentTypeName: parent },
    arguments: args,
    identity: event.identity,
    request: { headers: {} },
  };
  const r = await lambda.send(
    new InvokeCommand({ FunctionName: `${PREFIX}-${fn}`, Payload: Buffer.from(JSON.stringify(payload)) }),
  );
  const body = r.Payload ? JSON.parse(Buffer.from(r.Payload).toString() || "null") : null;
  if (r.FunctionError) {
    const raw = String(body?.errorMessage || "No se pudo completar.");
    return { ok: false, message: raw.replace(/^Unauthorized:?\s*/i, "") };
  }
  return { ok: true, data: body };
}

export function todayLocal(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
}

/** YYYY-MM-DD of a timestamp in Mexico City time (not UTC). */
export const localDate = (iso?: string | null) => (iso ? todayLocal(new Date(iso)) : null);

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd.slice(0, 10)}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** "hoy", "ayer", "hace 14 días": small models get this subtraction wrong. */
export function agoText(iso?: string | null, today = todayLocal()): string | null {
  const d = localDate(iso);
  if (!d) return null;
  const n = Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000);
  return n <= 0 ? "hoy" : n === 1 ? "ayer" : `hace ${n} días`;
}

// ─── Tool specs (Bedrock Converse format) ───────────────────────────────────

export const obj = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  json: { type: "object", properties, required },
});

export const TOOL_SPECS = [
  { toolSpec: { name: "mis_paquetes", description: "Paquetes del residente: los que esperan en caseta y los entregados recientemente.", inputSchema: obj() } },
  { toolSpec: { name: "mi_estado_de_cuenta", description: "Saldo, situación (al corriente / con adeudo), cargos recientes del departamento y datos bancarios para pagar la cuota.", inputSchema: obj() } },
  { toolSpec: { name: "avisos", description: "Avisos recientes publicados por la administración.", inputSchema: obj() } },
  { toolSpec: { name: "horarios_de_servicios", description: "Horarios de servicios del condominio (basura, jardinería, mantenimiento, etc.).", inputSchema: obj() } },
  { toolSpec: { name: "amenidades", description: "Lista de amenidades (salón, asador, alberca...) con horario, días que abren, turnos y cuántas reservas caben por turno.", inputSchema: obj() } },
  {
    toolSpec: {
      name: "disponibilidad_amenidad",
      description: "Horarios libres de una amenidad en una fecha: turnos, rangos libres o el día completo, según su forma de reserva.",
      inputSchema: obj(
        { amenidad: { type: "string", description: "Nombre de la amenidad, como lo dijo el residente (ej. «salón de fiestas»)" }, fecha: { type: "string", description: "YYYY-MM-DD" } },
        ["amenidad", "fecha"],
      ),
    },
  },
  { toolSpec: { name: "mis_reservas", description: "Próximas reservas de amenidades del residente, con su id.", inputSchema: obj() } },
  { toolSpec: { name: "mis_pases_de_visita", description: "Pases de visita que el residente ha creado y su estado.", inputSchema: obj() } },
  {
    toolSpec: {
      name: "proponer_reserva",
      description: "Propone reservar una amenidad. NO reserva: el residente debe confirmar en la tarjeta. Verifica antes la disponibilidad.",
      inputSchema: obj(
        {
          amenidad: { type: "string", description: "Nombre de la amenidad" },
          fecha: { type: "string", description: "YYYY-MM-DD" },
          horaInicio: { type: "string", description: "HH:MM en 24 horas, tal como la pidió el residente. En turnos fijos se toma el turno que la contiene. Omítela si es de día completo" },
          horaFin: { type: "string", description: "HH:MM en 24 horas. Solo en horario libre, y ahí es obligatoria: pregúntala si no la dijo" },
          invitados: { type: "integer" },
        },
        ["amenidad", "fecha"],
      ),
    },
  },
  {
    toolSpec: {
      name: "proponer_cancelar_reserva",
      description: "Propone cancelar una reserva del residente (id de 'mis_reservas'). El residente debe confirmar.",
      inputSchema: obj({ reservationId: { type: "string" } }, ["reservationId"]),
    },
  },
  {
    toolSpec: {
      name: "proponer_pase_de_visita",
      description: "Propone crear un pase de visita (QR) para que un visitante entre. Vale por días completos (no lleva hora). El residente debe confirmar.",
      inputSchema: obj(
        {
          nombreVisitante: { type: "string" },
          desde: { type: "string", description: "YYYY-MM-DD" },
          hasta: { type: "string", description: "YYYY-MM-DD; igual a 'desde' si es un solo día" },
        },
        ["nombreVisitante", "desde", "hasta"],
      ),
    },
  },
  {
    toolSpec: {
      name: "proponer_reporte",
      description: "Propone levantar un reporte de incidencia a la administración. El residente debe confirmar.",
      inputSchema: obj(
        {
          categoria: { type: "string", enum: ["Mantenimiento", "Seguridad", "Limpieza", "Ruido", "Otro"] },
          descripcion: { type: "string" },
        },
        ["categoria", "descripcion"],
      ),
    },
  },
  {
    toolSpec: {
      name: "sin_respuesta",
      description: "Úsala SOLO cuando ni la información del condominio ni las herramientas contienen la respuesta. No la uses si pudiste responder. Registra la pregunta para que la administración la agregue; no pidas permiso al residente.",
      inputSchema: obj({ pregunta: { type: "string" } }, ["pregunta"]),
    },
  },
];

// ─── Pending actions ────────────────────────────────────────────────────────

export interface PendingAction {
  id: string;
  type:
    | "RESERVA" | "CANCELAR_RESERVA" | "PASE_VISITA" | "REPORTE" // resident
    | "AVISO" | "ESTADO_INCIDENCIA" | "ESTADO_MANTENIMIENTO"; // admin
  summary: string;
  /** The exact mutation to run on confirm. */
  fn: string;
  field: string;
  args: Record<string, unknown>;
  status: "PENDING" | "CONFIRMED" | "CANCELLED" | "FAILED";
  createdAt: string;
}

export const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const fmtDate = (ymd: string) =>
  new Intl.DateTimeFormat("es-MX", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(
    new Date(`${ymd}T12:00:00Z`),
  );

export interface ToolOutcome {
  result: unknown;
  action?: PendingAction;
  gap?: string;
}

const DAY_NAMES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
/** Monday first: "viernes, sábado y domingo". */
export function dayList(days?: unknown[]): string {
  const d = [...new Set((days || []).map(Number))].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((n) => DAY_NAMES[n]);
  return d.length === 7 ? "todos los días" : d.length > 1 ? `${d.slice(0, -1).join(", ")} y ${d.at(-1)}` : d[0] || "sin días definidos";
}
const plain = (x: unknown) => String(x ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/** Every slot of a day, as the reservations resolver cuts them. */
export function slotsOf(a: { openTime: string; closeTime: string; slotMinutes: number }): string[] {
  const min = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const out: string[] = [];
  const step = Number(a.slotMinutes);
  if (!(step > 0)) return out;
  for (let s = min(a.openTime); s + step <= min(a.closeTime); s += step) out.push(`${hm(s)} a ${hm(s + step)}`);
  return out;
}

/** Amenities that cost are paid from the app after booking. */
export const PAY_NOTE = "Hay un día para pagar desde Amenidades > Mis reservas o el espacio se libera";
const money = (n: number) => `$${Number(n).toLocaleString("es-MX", { maximumFractionDigits: 2 })}`;

/** How each amenity is booked, in words the model can repeat. */
export function bookingInfo(a: any) {
  if (a.bookingMode === "FULL_DAY") return { forma_de_reserva: "día completo: una sola reserva por día, no se pregunta la hora" };
  if (a.bookingMode === "FREE") return { forma_de_reserva: "horario libre: el residente elige hora de inicio y de fin, de media en media hora", reservas_a_la_vez: a.capacity };
  return { forma_de_reserva: "turnos fijos", reservas_por_turno: a.capacity, turnos: slotsOf(a) };
}

type Cell = { startTime: string; endTime: string; available: number };
/** Steps of a FREE day joined into ranges: "08:00–12:00 free, 12:00–14:00 taken". */
export function joinCells(cells: Cell[]): Cell[] {
  const out: Cell[] = [];
  for (const c of cells) {
    const prev = out.at(-1);
    if (prev && prev.endTime === c.startTime && prev.available > 0 === c.available > 0) {
      prev.endTime = c.endTime;
      prev.available = Math.min(prev.available, c.available);
    } else out.push({ startTime: c.startTime, endTime: c.endTime, available: c.available });
  }
  return out;
}

/** The part of a day a booking takes, or why it can't. Hours are 24 h "HH:MM". */
export function pickBooking(mode: string | undefined, cells: Cell[], from?: string, to?: string): { slot?: Cell; error?: string } {
  const free = () => joinCells(cells).filter((c) => c.available > 0).map((c) => `${c.startTime} a ${c.endTime}`);
  const list = mode === "FREE" ? free() : cells.filter((c) => c.available > 0).map((c) => `${c.startTime} a ${c.endTime}`);
  const others = list.length ? ` Libre: ${list.join(", ")}.` : " Ese día ya no hay lugar.";
  if (mode === "FULL_DAY") return cells[0]?.available > 0 ? { slot: cells[0] } : { error: "Ese día ya está reservado. Ofrece otra fecha." };
  if (!from) return { error: `Falta la hora de inicio; pregúntala.${others}` };
  if (mode !== "FREE") {
    const slot = cells.find((s) => s.startTime <= from && from < s.endTime);
    if (!slot) return { error: `Ese horario no es un turno de la amenidad.${others}` };
    return slot.available > 0 ? { slot } : { error: `El turno de ${slot.startTime} a ${slot.endTime} ya está ocupado.${others}` };
  }
  if (!to) return { error: "Falta la hora de fin; pregunta hasta qué hora." };
  if (to <= from) return { error: "La hora de fin debe ser después de la de inicio." };
  // Whole steps that cover what was asked: 10:10–11:20 → 10:00–11:30.
  const span = cells.filter((c) => c.startTime < to && c.endTime > from);
  if (!span.length || span[0].startTime > from || span.at(-1)!.endTime < to) return { error: `Ese horario no está disponible.${others}` };
  if (span.some((c) => c.available < 1)) return { error: `Parte de ese horario ya está ocupada.${others}` };
  return { slot: { startTime: span[0].startTime, endTime: span.at(-1)!.endTime, available: Math.min(...span.map((c) => c.available)) } };
}

/** The amenity the resident means, by name ("el salón") or id. The model is never trusted with ids. */
export function findAmenity(all: any[], ref: unknown): { amenity?: any; error?: string } {
  const byId = all.find((a) => a.id === ref);
  if (byId) return { amenity: byId };
  const names = all.map((a) => a.name).join(", ");
  const words = plain(ref).split(" ").filter((w) => w.length > 2 && !["del", "las", "los", "una", "area"].includes(w));
  const score = (a: any) => { const n = plain(a.name).split(" "); return words.filter((w) => n.some((x) => x === w || (w.length > 3 && x.startsWith(w.replace(/e?s$/, ""))))).length; };
  const exact = all.filter((a) => plain(a.name) === plain(ref));
  if (exact.length === 1) return { amenity: exact[0] };
  const best = Math.max(0, ...all.map(score));
  const hits = best ? all.filter((a) => score(a) === best) : [];
  if (hits.length === 1) return { amenity: hits[0] };
  if (hits.length > 1) return { error: `Hay varias parecidas: ${hits.map((a) => a.name).join(", ")}. Pregunta cuál.` };
  return { error: names ? `No existe esa amenidad. Las que hay son: ${names}.` : "El edificio no tiene amenidades registradas." };
}

/**
 * The person named a weekday and the model picked a date that falls on another:
 * returns what to tell it. Null when it matches or the message is not that clear.
 */
export function weekdayMismatch(question: string, fecha: unknown, today = todayLocal()): string | null {
  if (typeof fecha !== "string" || !YMD.test(fecha)) return null;
  const q = plain(question).replace(/\b(en|por|de) la manana\b/g, "");
  if (/\b(hoy|manana|pasado)\b/.test(q)) return null;
  const said = DAY_NAMES.map(plain).flatMap((d, i) => (new RegExp(`\\b${d}s?\\b`).test(q) ? [i] : []));
  const dow = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();
  if (!said.length || said.includes(dow(fecha))) return null;
  const next = said.map((d) => addDays(today, (d - dow(today) + 7) % 7));
  return `La persona pidió ${said.map((d) => DAY_NAMES[d]).join(" o ")}, pero ${fecha} es ${DAY_NAMES[dow(fecha)]}. Usa ${next.join(" o ")}.`;
}

async function amenityFor(event: AppSyncResolverEvent<any>, buildingId: string, ref: unknown) {
  const r = await invokeAs(event, "amenities-resolver", "listAmenities", { buildingId });
  if (!r.ok) return { error: r.message };
  const f = findAmenity((r.data?.items || []) as any[], ref);
  if (f.amenity && f.amenity.status === "OUT_OF_SERVICE") return { error: `${f.amenity.name} está fuera de servicio por ahora.` };
  return f;
}

/** Runs one tool. Errors come back as data so the model can explain them. */
export async function runTool(
  event: AppSyncResolverEvent<any>,
  me: Me,
  name: string,
  input: Record<string, any>,
): Promise<ToolOutcome> {
  const B = me.buildingId;
  switch (name) {
    case "mis_paquetes": {
      const r = await invokeAs(event, "packages-resolver", "listMyPackages", { residentId: me.residentId, limit: 30 });
      if (!r.ok) return { result: { error: r.message } };
      const items = (r.data?.items || []) as any[];
      const pending = items.filter((p) => p.status === "RECIBIDO" || p.status === "NOTIFICADO");
      const delivered = items.filter((p) => p.status === "ENTREGADO").slice(0, 5);
      return {
        result: {
          esperando_en_caseta: pending.map((p) => ({
            paqueteria: p.carrier || null, para: p.recipientName || p.residentName, llego: localDate(p.createdAt), hace: agoText(p.createdAt),
          })),
          entregados_recientes: delivered.map((p) => ({
            paqueteria: p.carrier || null, entregado: localDate(p.deliveredAt), hace: agoText(p.deliveredAt), recogio: p.pickedUpByName || null,
          })),
          nota: "El código de retiro está en la pestaña Paquetes de la app; no lo compartas por aquí.",
        },
      };
    }
    case "mi_estado_de_cuenta": {
      const [bal, chg, cfg] = await Promise.all([
        invokeAs(event, "finance-resolver", "getUnitBalance", { buildingId: B, unitId: me.unitId }),
        invokeAs(event, "finance-resolver", "listUnitCharges", { unitId: me.unitId, limit: 12 }),
        invokeAs(event, "finance-resolver", "getFinanceConfig", { buildingId: B }),
      ]);
      const b = bal.ok ? bal.data : null;
      const c = cfg.ok ? cfg.data : null;
      return {
        result: {
          saldo_pendiente: b?.balance ?? 0,
          situacion: b?.standing ?? null,
          monto_vencido: b?.overdueAmount ?? 0,
          referencia_spei: b?.speiReference ?? null,
          cargos: chg.ok
            ? ((chg.data?.items || []) as any[]).map((x) => ({
                periodo: x.period, concepto: x.description, total: x.totalDue ?? x.amount, pagado: x.paidAmount ?? 0,
                estatus: x.status, vence: x.dueDate, ...(x.openingBalance ? { nota: "saldo del sistema anterior; no genera recargo automático" } : c && x.dueDate ? { sin_recargo_hasta: addDays(x.dueDate, Number(c.gracePeriodDays) || 0) } : {}), dias_de_atraso: x.daysOverdue ?? 0,
              }))
            : [],
          como_pagar: c
            ? { cuota_mensual: b?.monthlyFee ?? c.monthlyFee, banco: c.bankName, clabe: c.bankClabe, titular: c.bankHolder }
            : null,
        },
      };
    }
    case "avisos": {
      const r = await invokeAs(event, "admin-resolver", "listAnnouncements", { buildingId: B });
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: ((r.data?.items || []) as any[]).slice(0, 10).map((a) => ({
          titulo: a.title, texto: String(a.body || "").slice(0, 800), fecha: localDate(a.createdAt),
        })),
      };
    }
    case "horarios_de_servicios": {
      const r = await invokeAs(event, "operations-resolver", "listServiceSchedules", { buildingId: B });
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: ((r.data?.items || []) as any[]).map((s) => ({
          servicio: s.title, categoria: s.category, dias: s.days, de: s.startTime, a: s.endTime, notas: s.notes || null,
        })),
      };
    }
    case "amenidades": {
      const r = await invokeAs(event, "amenities-resolver", "listAmenities", { buildingId: B });
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: ((r.data?.items || []) as any[]).map((a) => ({
          id: a.id, nombre: a.name, descripcion: a.description || null, abre: a.openTime, cierra: a.closeTime,
          dias: dayList(a.days),
          ...bookingInfo(a),
          ...(a.requiresPayment ? { costo: a.price, pago: PAY_NOTE } : {}), estado: a.status === "OUT_OF_SERVICE" ? "fuera de servicio" : "disponible",
        })),
      };
    }
    case "disponibilidad_amenidad": {
      if (!YMD.test(input.fecha || "")) return { result: { error: "Fecha inválida, usa YYYY-MM-DD." } };
      if (input.fecha < todayLocal()) return { result: { error: `Esa fecha ya pasó. Hoy es ${fmtDate(todayLocal())} (${todayLocal()}); vuelve a consultar con la fecha correcta.` } };
      const { amenity, error } = await amenityFor(event, B, input.amenidad ?? input.amenityId);
      if (!amenity) return { result: { error } };
      const r = await invokeAs(event, "amenities-resolver", "getAmenityAvailability", {
        buildingId: B, amenityId: amenity.id, date: input.fecha,
      });
      if (!r.ok) return { result: { error: r.message } };
      if (!(r.data || []).length) {
        return { result: { error: `${amenity.name} no tiene turnos el ${fmtDate(input.fecha)}. Abre: ${dayList(amenity.days)}, de ${amenity.openTime} a ${amenity.closeTime}.` } };
      }
      return {
        result: (amenity.bookingMode === "FREE" ? joinCells(r.data) : (r.data as Cell[])).map((s) => ({ inicio: s.startTime, fin: s.endTime, lugares_libres: s.available })),
      };
    }
    case "mis_reservas": {
      const r = await invokeAs(event, "amenities-resolver", "listMyReservations", { residentId: me.residentId });
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: ((r.data?.items || []) as any[]).map((x) => ({
          id: x.id, amenidad: x.amenityName, fecha: x.date, de: x.startTime, a: x.endTime,
          ...(x.payment ? { pago: x.payment.status === "PAID" ? "pagada" : x.payment.status === "IN_REVIEW" ? "comprobante en revisión" : `falta pagar ${money(x.payment.amount)}` } : {}),
        })),
      };
    }
    case "mis_pases_de_visita": {
      const r = await invokeAs(event, "visitors-resolver", "listMyVisitPasses", {});
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: ((r.data?.items || []) as any[]).slice(0, 15).map((p) => ({
          visitante: p.visitorName, desde: p.validFrom, hasta: p.validUntil === "2099-12-31" ? "indefinido" : p.validUntil, estado: p.state, tipo: p.kind,
        })),
      };
    }

    // ── Proposals ──────────────────────────────────────────────────────────
    case "proponer_reserva": {
      const { fecha, horaInicio, horaFin } = input;
      if (!YMD.test(fecha || "") || (horaInicio && !HM.test(horaInicio)) || (horaFin && !HM.test(horaFin))) {
        return { result: { error: "Fecha u hora inválidas (YYYY-MM-DD, HH:MM)." } };
      }
      if (fecha < todayLocal()) return { result: { error: "Esa fecha ya pasó." } };
      const { amenity, error } = await amenityFor(event, B, input.amenidad ?? input.amenityId);
      if (!amenity) return { result: { error } };
      const amenityId = amenity.id;
      const slots = await invokeAs(event, "amenities-resolver", "getAmenityAvailability", { buildingId: B, amenityId, date: fecha });
      if (!slots.ok) return { result: { error: slots.message } };
      // "8 pm" inside the 18:00–21:00 slot means that slot; the card shows its hours.
      const { slot, error: why } = pickBooking(amenity.bookingMode, (slots.data || []) as Cell[], horaInicio, horaFin);
      if (!slot) return { result: { error: why } };
      const guests = Number.isInteger(input.invitados) && input.invitados > 0 ? input.invitados : undefined;
      const action = newAction("RESERVA",
        `Reservar ${amenity.name} el ${fmtDate(fecha)}, ${amenity.bookingMode === "FULL_DAY" ? "todo el día" : `de ${slot.startTime} a ${slot.endTime}`}${guests ? ` (${guests} invitados)` : ""}${amenity.requiresPayment ? `. Cuesta ${money(amenity.price)}. ${PAY_NOTE}.` : ""}`,
        "amenities-resolver", "createReservation",
        { input: { buildingId: B, amenityId, residentId: me.residentId, date: fecha, startTime: slot.startTime, ...(amenity.bookingMode === "FREE" ? { endTime: slot.endTime } : {}), ...(guests ? { guests } : {}) } });
      return { result: { propuesta: action.summary, estado: "Esperando confirmación del residente" }, action };
    }
    case "proponer_cancelar_reserva": {
      const r = await invokeAs(event, "amenities-resolver", "listMyReservations", { residentId: me.residentId });
      const resv = r.ok ? ((r.data?.items || []) as any[]).find((x) => x.id === input.reservationId) : null;
      if (!resv) return { result: { error: "No encontré esa reserva entre tus próximas reservas." } };
      const action = newAction("CANCELAR_RESERVA",
        `Cancelar tu reserva de ${resv.amenityName} del ${fmtDate(resv.date)}, ${resv.startTime}–${resv.endTime}`,
        "amenities-resolver", "cancelReservation", { buildingId: B, reservationId: resv.id });
      return { result: { propuesta: action.summary, estado: "Esperando confirmación del residente" }, action };
    }
    case "proponer_pase_de_visita": {
      const name = String(input.nombreVisitante || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const { desde, hasta } = input;
      if (name.length < 2) return { result: { error: "Falta el nombre del visitante." } };
      if (!YMD.test(desde || "") || !YMD.test(hasta || "") || hasta < desde) {
        return { result: { error: "Fechas inválidas (YYYY-MM-DD, 'hasta' no antes de 'desde')." } };
      }
      if (desde < todayLocal()) return { result: { error: "La fecha de inicio ya pasó." } };
      const range = desde === hasta ? `el ${fmtDate(desde)}` : `del ${fmtDate(desde)} al ${fmtDate(hasta)}`;
      const action = newAction("PASE_VISITA", `Crear pase de visita para ${name}, ${range}`,
        "visitors-resolver", "createVisitPass", { input: { visitorName: name, validFrom: desde, validUntil: hasta } });
      return { result: { propuesta: action.summary, estado: "Esperando confirmación del residente" }, action };
    }
    case "proponer_reporte": {
      const cats = ["Mantenimiento", "Seguridad", "Limpieza", "Ruido", "Otro"];
      const categoria = cats.includes(input.categoria) ? input.categoria : "Otro";
      const descripcion = String(input.descripcion || "").trim().slice(0, 1000);
      if (descripcion.length < 5) return { result: { error: "Falta describir el problema." } };
      const action = newAction("REPORTE", `Enviar reporte de ${categoria.toLowerCase()} a la administración: “${descripcion}”`,
        "admin-resolver", "createReport",
        { input: { buildingId: B, residentId: me.residentId, category: categoria, description: descripcion } });
      return { result: { propuesta: action.summary, estado: "Esperando confirmación del residente" }, action };
    }
    case "sin_respuesta": {
      const q = String(input.pregunta || "").trim().slice(0, 300);
      return { result: { registrado: true }, gap: q };
    }
    default:
      return { result: { error: `Herramienta desconocida: ${name}` } };
  }
}

export function newAction(type: PendingAction["type"], summary: string, fn: string, field: string, args: Record<string, unknown>): PendingAction {
  return { id: randomUUID(), type, summary, fn, field, args, status: "PENDING", createdAt: new Date().toISOString() };
}
