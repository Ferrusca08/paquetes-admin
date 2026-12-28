/**
 * Assistant tools for building administrators.
 *
 * Same rules as the resident tools (tools.ts): every call goes through the
 * existing resolver Lambdas with the administrator's own identity, so they
 * only see the buildings they're assigned to, and actions are proposals that
 * run only after the administrator confirms the card.
 *
 * Totals are computed here, not by the model: small models add badly, and the
 * grounding guardrail only accepts numbers that appear in tool results.
 */
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { AppSyncResolverEvent } from "../shared/types.js";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PK } from "../shared/constants.js";
import { YMD, fmtDate, invokeAs, localDate, newAction, obj, todayLocal, type ToolOutcome } from "./tools.js";

export interface Admin {
  buildingId: string;
  sub: string;
  name: string;
}

const MAX_ROWS = 25;
const items = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : []);
const unit = (x: any) => [x?.towerName, x?.unitNumber].filter(Boolean).join(" ") || null;
const round2 = (n: number) => Math.round(n * 100) / 100;
const sum = (xs: number[]) => round2(xs.reduce((a, b) => a + (Number(b) || 0), 0));
const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const clip = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const REPORT_STATUS: Record<string, "OPEN" | "RESOLVED"> = { ABIERTA: "OPEN", RESUELTA: "RESOLVED" };
const MAINT_STATUS: Record<string, string> = {
  PENDIENTE: "PENDING", EN_PROCESO: "IN_PROGRESS", COMPLETADO: "DONE", CANCELADO: "CANCELLED",
};
const MAINT_LABEL: Record<string, string> = {
  PENDING: "pendiente", IN_PROGRESS: "en proceso", DONE: "completado", CANCELLED: "cancelado",
};

export const ADMIN_TOOL_SPECS = [
  {
    toolSpec: {
      name: "resumen_finanzas",
      description: "Resumen de cobranza de un mes: total cargado, cobrado, pendiente, vencido y número de departamentos pagados y con adeudo.",
      inputSchema: obj({ periodo: { type: "string", description: "YYYY-MM; por omisión el mes actual" } }),
    },
  },
  {
    toolSpec: {
      name: "adeudos",
      description: "Departamentos con saldo pendiente, ordenados por monto vencido, con totales ya calculados. 'cargos_abiertos' sirve para preguntas como 'quién debe 2 meses o más'.",
      inputSchema: obj({
        solo_vencidos: { type: "boolean", description: "true = solo con pagos vencidos (por omisión true)" },
        minimo_cargos_abiertos: { type: "integer", description: "por omisión 1" },
      }),
    },
  },
  { toolSpec: { name: "comprobantes_por_revisar", description: "Comprobantes de pago que subieron los residentes y esperan revisión.", inputSchema: obj() } },
  { toolSpec: { name: "paquetes", description: "Paquetes en caseta: total pendiente y los que llevan más de 15 días en caseta.", inputSchema: obj() } },
  {
    toolSpec: {
      name: "incidencias",
      description: "Reportes de incidencias de los residentes, con su id.",
      inputSchema: obj({ estado: { type: "string", enum: ["ABIERTA", "RESUELTA", "TODAS"], description: "por omisión ABIERTA" } }),
    },
  },
  {
    toolSpec: {
      name: "mantenimientos",
      description: "Trabajos de mantenimiento programados, con su id.",
      inputSchema: obj({ estado: { type: "string", enum: ["ABIERTOS", "COMPLETADOS", "TODOS"], description: "por omisión ABIERTOS (pendientes y en proceso)" } }),
    },
  },
  {
    toolSpec: {
      name: "reservas",
      description: "Reservas de amenidades entre dos fechas (máximo 31 días).",
      inputSchema: obj({
        desde: { type: "string", description: "YYYY-MM-DD; por omisión hoy" },
        hasta: { type: "string", description: "YYYY-MM-DD; por omisión 7 días después de 'desde'" },
      }),
    },
  },
  { toolSpec: { name: "visitas", description: "Visitantes dentro del edificio ahora y visitas esperadas hoy.", inputSchema: obj() } },
  { toolSpec: { name: "personal_en_turno", description: "Personal (guardias, limpieza, mantenimiento) en turno ahora.", inputSchema: obj() } },
  { toolSpec: { name: "avisos", description: "Avisos publicados recientemente.", inputSchema: obj() } },
  { toolSpec: { name: "preguntas_de_residentes", description: "Preguntas que los residentes le hicieron al asistente y no tuvieron respuesta.", inputSchema: obj() } },
  {
    toolSpec: {
      name: "proponer_aviso",
      description: "Propone publicar un aviso para todos los residentes (les llega notificación). Redacta tú el título y el texto, claros y amables. NO publica: el administrador confirma en la tarjeta.",
      inputSchema: obj(
        { titulo: { type: "string", description: "máx. 80 caracteres" }, texto: { type: "string", description: "máx. 1500 caracteres" } },
        ["titulo", "texto"],
      ),
    },
  },
  {
    toolSpec: {
      name: "proponer_estado_incidencia",
      description: "Propone marcar una incidencia (id de 'incidencias') como resuelta o reabrirla. El administrador confirma.",
      inputSchema: obj(
        { reportId: { type: "string" }, estado: { type: "string", enum: ["RESUELTA", "ABIERTA"] } },
        ["reportId", "estado"],
      ),
    },
  },
  {
    toolSpec: {
      name: "proponer_estado_mantenimiento",
      description: "Propone cambiar el estado de un mantenimiento (id de 'mantenimientos'). El administrador confirma.",
      inputSchema: obj(
        { maintenanceId: { type: "string" }, estado: { type: "string", enum: ["PENDIENTE", "EN_PROCESO", "COMPLETADO", "CANCELADO"] } },
        ["maintenanceId", "estado"],
      ),
    },
  },
];

const proposal = (summary: string) => ({ propuesta: summary, estado: "Esperando confirmación del administrador" });

export async function runAdminTool(
  event: AppSyncResolverEvent<any>,
  adm: Admin,
  name: string,
  input: Record<string, any>,
): Promise<ToolOutcome> {
  const B = adm.buildingId;
  switch (name) {
    case "resumen_finanzas": {
      const periodo = /^\d{4}-\d{2}$/.test(input.periodo || "") ? input.periodo : todayLocal().slice(0, 7);
      const r = await invokeAs(event, "finance-resolver", "getFinanceSummary", { buildingId: B, period: periodo });
      if (!r.ok) return { result: { error: r.message } };
      const s = r.data || {};
      const pct = s.totalCharged ? Math.round((s.totalCollected / s.totalCharged) * 100) : 0;
      return {
        result: {
          periodo, total_cargado: s.totalCharged, total_cobrado: s.totalCollected, porcentaje_cobrado: pct,
          total_pendiente: s.totalPending, total_vencido: s.totalOverdue, total_condonado: s.totalWaived ?? 0,
          departamentos: s.unitsTotal, departamentos_pagados: s.unitsPaid, departamentos_con_adeudo: s.unitsOverdue,
        },
      };
    }
    case "adeudos": {
      const r = await invokeAs(event, "finance-resolver", "listBalances", { buildingId: B });
      if (!r.ok) return { result: { error: r.message } };
      const onlyOverdue = input.solo_vencidos !== false;
      const minOpen = Number.isInteger(input.minimo_cargos_abiertos) ? Math.max(1, input.minimo_cargos_abiertos) : 1;
      const rows = items(r.data)
        .filter((b) => b.balance > 0 && (b.openCharges ?? 0) >= minOpen && (!onlyOverdue || (b.overdueAmount ?? 0) > 0))
        .sort((a, b) => (b.overdueAmount ?? 0) - (a.overdueAmount ?? 0) || b.balance - a.balance);
      return {
        result: {
          departamentos_con_adeudo: rows.length,
          total_saldo: sum(rows.map((b) => b.balance)),
          total_vencido: sum(rows.map((b) => b.overdueAmount ?? 0)),
          lista: rows.slice(0, MAX_ROWS).map((b) => ({
            departamento: unit(b), residente: b.residentName || null, saldo: round2(b.balance),
            vencido: round2(b.overdueAmount ?? 0), cargos_abiertos: b.openCharges ?? 0, ultimo_pago: localDate(b.lastPaymentAt),
          })),
          ...(rows.length > MAX_ROWS ? { nota: `Se muestran ${MAX_ROWS} de ${rows.length}; el resto está en Finanzas.` } : {}),
        },
      };
    }
    case "comprobantes_por_revisar": {
      const r = await invokeAs(event, "finance-resolver", "listPaymentReceipts", { buildingId: B, status: "PENDING" });
      if (!r.ok) return { result: { error: r.message } };
      const rows = items(r.data);
      return {
        result: {
          por_revisar: rows.length,
          monto_total: sum(rows.map((x) => x.amount)),
          lista: rows.slice(0, MAX_ROWS).map((x) => ({
            departamento: unit(x), residente: x.residentName || null, monto: x.amount, fecha_pago: x.paidDate, metodo: x.method,
          })),
        },
      };
    }
    case "paquetes": {
      const [snap, old] = await Promise.all([
        invokeAs(event, "packages-resolver", "pendingPickupSnapshot", { buildingId: B }),
        invokeAs(event, "packages-resolver", "listForgottenPackages", { buildingId: B }),
      ]);
      const units = snap.ok ? items(snap.data) : [];
      const overdue = (old.ok ? items(old.data) : []).filter((f) => f.stage === "ADMINISTRACION").sort((a, b) => b.daysWaiting - a.daysWaiting);
      return {
        result: {
          paquetes_en_caseta: units.reduce((n, u) => n + (u.packages?.length || 0), 0),
          departamentos_con_paquetes: units.length,
          mas_de_15_dias: overdue.slice(0, MAX_ROWS).map((f) => ({
            departamento: unit(f.package), residente: f.package?.residentName || null, paqueteria: f.package?.carrier || null,
            dias_esperando: f.daysWaiting, recordatorios: f.reminderCount,
            residente_tiene_app: f.residentHasApp,
          })),
          total_mas_de_15_dias: overdue.length,
        },
      };
    }
    case "incidencias": {
      const r = await invokeAs(event, "admin-resolver", "listReports", { buildingId: B });
      if (!r.ok) return { result: { error: r.message } };
      const want = input.estado === "TODAS" ? null : REPORT_STATUS[input.estado] ?? "OPEN";
      const rows = items(r.data).filter((x) => !want || x.status === want);
      return {
        result: {
          total: rows.length,
          lista: rows.slice(0, MAX_ROWS).map((x) => ({
            id: x.id, categoria: x.category, descripcion: clip(x.description, 300), departamento: unit(x),
            residente: x.residentName || null, fecha: localDate(x.createdAt), estado: x.status === "OPEN" ? "abierta" : "resuelta",
          })),
        },
      };
    }
    case "mantenimientos": {
      const r = await invokeAs(event, "operations-resolver", "listMaintenance", { buildingId: B });
      if (!r.ok) return { result: { error: r.message } };
      const est = input.estado || "ABIERTOS";
      const rows = items(r.data).filter((m) =>
        est === "TODOS" ? true : est === "COMPLETADOS" ? m.status === "DONE" : m.status === "PENDING" || m.status === "IN_PROGRESS",
      );
      return {
        result: {
          total: rows.length,
          costo_total: sum(rows.map((m) => m.cost ?? 0)),
          lista: rows.slice(0, MAX_ROWS).map((m) => ({
            id: m.id, titulo: m.title, area: m.area || null, prioridad: m.priority, estado: MAINT_LABEL[m.status] ?? m.status,
            fecha: m.scheduledDate, hora: m.scheduledTime || null, asignado_a: m.assignedTo || null, costo: m.cost ?? null,
          })),
        },
      };
    }
    case "reservas": {
      const desde = YMD.test(input.desde || "") ? input.desde : todayLocal();
      let hasta = YMD.test(input.hasta || "") ? input.hasta : addDays(desde, 7);
      if (hasta < desde) hasta = desde;
      if (hasta > addDays(desde, 31)) hasta = addDays(desde, 31);
      const r = await invokeAs(event, "amenities-resolver", "listReservations", { buildingId: B, fromDate: desde, toDate: hasta });
      if (!r.ok) return { result: { error: r.message } };
      const rows = items(r.data).sort((a, b) => `${a.date}${a.startTime}`.localeCompare(`${b.date}${b.startTime}`));
      return {
        result: {
          desde, hasta, total: rows.length,
          lista: rows.slice(0, MAX_ROWS).map((x) => ({
            amenidad: x.amenityName, fecha: x.date, de: x.startTime, a: x.endTime, residente: x.residentName,
            departamento: unit(x), invitados: x.guests ?? null,
          })),
        },
      };
    }
    case "visitas": {
      const [active, expected] = await Promise.all([
        invokeAs(event, "visitors-resolver", "listActiveVisits", { buildingId: B }),
        invokeAs(event, "visitors-resolver", "listExpectedVisits", { buildingId: B }),
      ]);
      const a = active.ok ? items(active.data) : [];
      const e = expected.ok ? items(expected.data) : [];
      return {
        result: {
          dentro_ahora: a.length,
          visitantes_dentro: a.slice(0, MAX_ROWS).map((v) => ({
            visitante: v.visitorName, departamento: unit(v), entro: v.checkInAt, registro: v.checkedInByName || v.registeredBy,
          })),
          esperadas_hoy: e.length,
          visitas_esperadas: e.slice(0, MAX_ROWS).map((p) => ({
            visitante: p.visitorName, departamento: unit(p), residente: p.residentName || null, tipo: p.kind || null,
          })),
        },
      };
    }
    case "personal_en_turno": {
      const r = await invokeAs(event, "operations-resolver", "getOnDuty", { buildingId: B });
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: items(r.data).map((s) => ({ nombre: s.personName, puesto: s.role, de: s.startTime, a: s.endTime, telefono: s.phone || null })),
      };
    }
    case "avisos": {
      const r = await invokeAs(event, "admin-resolver", "listAnnouncements", { buildingId: B });
      if (!r.ok) return { result: { error: r.message } };
      return {
        result: items(r.data).slice(0, 10).map((x) => ({ titulo: x.title, texto: clip(x.body, 600), fecha: localDate(x.createdAt) })),
      };
    }
    case "preguntas_de_residentes": {
      const r = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":pk": PK.building(B), ":sk": "ASSISTGAP#" },
          ScanIndexForward: false,
          Limit: 40,
        }),
      );
      return {
        result: {
          nota: "Se pueden responder en Documentos › Preguntas frecuentes del asistente.",
          preguntas: ((r.Items || []) as any[]).map((g) => ({ pregunta: g.question, fecha: localDate(g.createdAt) })),
        },
      };
    }

    // ── Proposals ──────────────────────────────────────────────────────────
    case "proponer_aviso": {
      const titulo = clip(input.titulo, 80);
      const texto = String(input.texto ?? "").trim().slice(0, 1500);
      if (titulo.length < 3 || texto.length < 5) return { result: { error: "Falta el título o el texto del aviso." } };
      const action = newAction("AVISO", `Publicar el aviso «${titulo}» para todos los residentes:\n${texto}`,
        "admin-resolver", "createAnnouncement", { input: { buildingId: B, title: titulo, body: texto } });
      return { result: proposal(action.summary), action };
    }
    case "proponer_estado_incidencia": {
      const status = REPORT_STATUS[input.estado];
      if (!status) return { result: { error: "Estado inválido: usa RESUELTA o ABIERTA." } };
      const r = await invokeAs(event, "admin-resolver", "listReports", { buildingId: B });
      const rep = r.ok ? items(r.data).find((x) => x.id === input.reportId) : null;
      if (!rep) return { result: { error: "No encontré esa incidencia; consulta 'incidencias' para ver los id." } };
      if (rep.status === status) return { result: { error: `Esa incidencia ya está ${status === "OPEN" ? "abierta" : "resuelta"}.` } };
      const verb = status === "RESOLVED" ? "Marcar como resuelta" : "Reabrir";
      const action = newAction("ESTADO_INCIDENCIA",
        `${verb} la incidencia de ${String(rep.category).toLowerCase()}${unit(rep) ? ` de ${unit(rep)}` : ""}: “${clip(rep.description, 140)}”`,
        "admin-resolver", "setReportStatus", { buildingId: B, reportId: rep.id, status });
      return { result: proposal(action.summary), action };
    }
    case "proponer_estado_mantenimiento": {
      const status = MAINT_STATUS[input.estado];
      if (!status) return { result: { error: "Estado inválido." } };
      const r = await invokeAs(event, "operations-resolver", "listMaintenance", { buildingId: B });
      const m = r.ok ? items(r.data).find((x) => x.id === input.maintenanceId) : null;
      if (!m) return { result: { error: "No encontré ese mantenimiento; consulta 'mantenimientos' para ver los id." } };
      if (m.status === status) return { result: { error: `Ese mantenimiento ya está ${MAINT_LABEL[status]}.` } };
      const action = newAction("ESTADO_MANTENIMIENTO",
        `Cambiar «${clip(m.title, 80)}» (${fmtDate(m.scheduledDate)}) de ${MAINT_LABEL[m.status]} a ${MAINT_LABEL[status]}`,
        "operations-resolver", "setMaintenanceStatus", { buildingId: B, maintenanceId: m.id, status });
      return { result: proposal(action.summary), action };
    }
    default:
      return { result: { error: `Herramienta desconocida: ${name}` } };
  }
}
