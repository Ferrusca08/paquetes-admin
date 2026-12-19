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

// ─── Tool specs (Bedrock Converse format) ───────────────────────────────────

export const obj = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  json: { type: "object", properties, required },
});

export const TOOL_SPECS = [
  { toolSpec: { name: "mis_paquetes", description: "Paquetes del residente: los que esperan en caseta y los entregados recientemente.", inputSchema: obj() } },
  { toolSpec: { name: "mi_estado_de_cuenta", description: "Saldo, situación (al corriente / con adeudo), cargos recientes del departamento y datos bancarios para pagar la cuota.", inputSchema: obj() } },
  { toolSpec: { name: "avisos", description: "Avisos recientes publicados por la administración.", inputSchema: obj() } },
  { toolSpec: { name: "horarios_de_servicios", description: "Horarios de servicios del condominio (basura, jardinería, mantenimiento, etc.).", inputSchema: obj() } },
  { toolSpec: { name: "amenidades", description: "Lista de amenidades (salón, asador, alberca...) con id, horario, días, aforo y duración de cada turno.", inputSchema: obj() } },
  {
    toolSpec: {
      name: "disponibilidad_amenidad",
      description: "Turnos libres de una amenidad en una fecha. Usa el id que devuelve 'amenidades'.",
      inputSchema: obj(
        { amenityId: { type: "string" }, fecha: { type: "string", description: "YYYY-MM-DD" } },
        ["amenityId", "fecha"],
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
          amenityId: { type: "string" },
          fecha: { type: "string", description: "YYYY-MM-DD" },
          horaInicio: { type: "string", description: "HH:MM, uno de los turnos disponibles" },
          invitados: { type: "integer" },
        },
        ["amenityId", "fecha", "horaInicio"],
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
            paqueteria: p.carrier || null, para: p.recipientName || p.residentName, llego: localDate(p.createdAt),
          })),
          entregados_recientes: delivered.map((p) => ({
            paqueteria: p.carrier || null, entregado: localDate(p.deliveredAt), recogio: p.pickedUpByName || null,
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
                estatus: x.status, vence: x.dueDate, dias_de_atraso: x.daysOverdue ?? 0,
              }))
            : [],
          como_pagar: c
            ? { cuota_mensual: c.monthlyFee, banco: c.bankName, clabe: c.bankClabe, titular: c.bankHolder, dias_de_gracia: c.gracePeriodDays }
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
          dias: a.days, aforo: a.capacity, minutos_por_turno: a.slotMinutes, estado: a.status,
        })),
        // days: 0 = domingo … 6 = sábado
      };
    }
    case "disponibilidad_amenidad": {
      if (!YMD.test(input.fecha || "")) return { result: { error: "Fecha inválida, usa YYYY-MM-DD." } };
      const r = await invokeAs(event, "amenities-resolver", "getAmenityAvailability", {
        buildingId: B, amenityId: input.amenityId, date: input.fecha,
      });
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: ((r.data || []) as any[]).map((s) => ({ inicio: s.startTime, fin: s.endTime, lugares_libres: s.available })),
      };
    }
    case "mis_reservas": {
      const r = await invokeAs(event, "amenities-resolver", "listMyReservations", { residentId: me.residentId });
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: ((r.data?.items || []) as any[]).map((x) => ({
          id: x.id, amenidad: x.amenityName, fecha: x.date, de: x.startTime, a: x.endTime,
        })),
      };
    }
    case "mis_pases_de_visita": {
      const r = await invokeAs(event, "visitors-resolver", "listMyVisitPasses", {});
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: ((r.data?.items || []) as any[]).slice(0, 15).map((p) => ({
          visitante: p.visitorName, desde: p.validFrom, hasta: p.validUntil, estado: p.state, tipo: p.kind,
        })),
      };
    }

    // ── Proposals ──────────────────────────────────────────────────────────
    case "proponer_reserva": {
      const { amenityId, fecha, horaInicio } = input;
      if (!YMD.test(fecha || "") || !HM.test(horaInicio || "")) {
        return { result: { error: "Fecha u hora inválidas (YYYY-MM-DD, HH:MM)." } };
      }
      if (fecha < todayLocal()) return { result: { error: "Esa fecha ya pasó." } };
      const [list, slots] = await Promise.all([
        invokeAs(event, "amenities-resolver", "listAmenities", { buildingId: B }),
        invokeAs(event, "amenities-resolver", "getAmenityAvailability", { buildingId: B, amenityId, date: fecha }),
      ]);
      const amenity = list.ok ? ((list.data?.items || []) as any[]).find((a) => a.id === amenityId) : null;
      if (!amenity) return { result: { error: "No encontré esa amenidad." } };
      if (!slots.ok) return { result: { error: slots.message } };
      const slot = ((slots.data || []) as any[]).find((s) => s.startTime === horaInicio);
      if (!slot) return { result: { error: "Ese horario no es un turno de la amenidad.", turnos: (slots.data || []).map((s: any) => s.startTime) } };
      if (slot.available < 1) return { result: { error: "Ese turno ya está lleno." } };
      const guests = Number.isInteger(input.invitados) && input.invitados > 0 ? input.invitados : undefined;
      const action = newAction("RESERVA",
        `Reservar ${amenity.name} el ${fmtDate(fecha)}, de ${slot.startTime} a ${slot.endTime}${guests ? ` (${guests} invitados)` : ""}`,
        "amenities-resolver", "createReservation",
        { input: { buildingId: B, amenityId, residentId: me.residentId, date: fecha, startTime: horaInicio, ...(guests ? { guests } : {}) } });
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
