/**
 * Alexa conversation: "¿tengo paquetes?", "¿cuánto debo?" and "apártame el
 * asador el sábado a las 3".
 *
 * It answers with the resident assistant's tools, which call the normal
 * resolvers as that resident: same permissions, same contracted modules, same
 * booking rules as the app. A booking is only proposed; it happens when the
 * person says yes.
 *
 * Dependencies come in as arguments so the whole conversation can be tested.
 */
import type { Me, PendingAction, ToolOutcome } from "../assistant-resolver/tools.js";
import type { Identity } from "./identity.js";
import {
  atTime, clean, isDay, joinEs, matchAmenities, pesos, pickHour, pickSlot, sayBalance, sayDay, sayPackages, sayRange, saySlots,
  type Account, type Amenity, type Slot, type WaitingPackage,
} from "./speech.js";

export interface Deps {
  identify(token?: string | null): Promise<Identity | null>;
  /** The resident's profile, or null when the account is not a resident's. */
  profile(who: Identity): Promise<Me | null>;
  tool(who: Identity, me: Me, name: string, input: Record<string, any>): Promise<ToolOutcome>;
  /** Runs a confirmed action. */
  run(who: Identity, action: PendingAction): Promise<{ ok: boolean; message?: string }>;
  onFault(where: string, err: unknown, who: Identity | null): Promise<void>;
  today(): string;
}

/** Survives between turns; Alexa sends it back on every request. */
interface Session {
  /** Opened with "abre mi condominio": stay for more questions. */
  open?: boolean;
  pending?: PendingAction;
  /** The pending booking costs money. */
  pay?: boolean;
  /** How the pending booking was announced, to repeat it. */
  said?: string;
}

interface Reply {
  text: string;
  /** Question left open; the microphone stays on. */
  ask?: string;
  end?: boolean;
  session?: Session;
  /** Slot of ReservarIntent that the next answer fills. */
  elicit?: { slot: string; intent: any };
  card?: "LinkAccount";
}

const EXAMPLES = "Puedes preguntarme si tienes paquetes, cuánto debes, o pedirme que aparte una amenidad.";

export async function handleAlexa(event: any, deps: Deps) {
  const req = event?.request ?? {};
  const s: Session = event?.session?.attributes ?? {};
  let who: Identity | null = null;
  const where = req.type === "IntentRequest" ? req.intent?.name : req.type;
  try {
    if (req.type === "SessionEndedRequest") return { version: "1.0", response: {} };
    const name: string | undefined = req.type === "IntentRequest" ? req.intent?.name : undefined;

    // These work without an account
    if (name === "AMAZON.StopIntent" || name === "AMAZON.CancelIntent" || name === "AMAZON.NavigateHomeIntent") {
      return out({ text: s.pending ? "Está bien, no reservé nada." : "Hasta luego.", end: true });
    }

    who = await deps.identify(event?.context?.System?.user?.accessToken ?? event?.session?.user?.accessToken);
    if (!who) {
      return out({ text: "Para ayudarte necesito que inicies sesión. Abre la app de Alexa y vincula tu cuenta de Urbantía.", card: "LinkAccount", end: true });
    }
    const me = await deps.profile(who);
    if (!me) return out({ text: "Por ahora solo puedo ayudar a residentes. Vincula la cuenta de tu departamento.", end: true });

    if (req.type === "LaunchRequest") {
      return out({ text: `Hola, ${clean(me.fullName).split(" ")[0]}. ${EXAMPLES}`, ask: "¿Qué necesitas?", session: { open: true } });
    }
    switch (name) {
      case "PaquetesIntent": {
        const r = await deps.tool(who, me, "mis_paquetes", {});
        const e = errorOf(r);
        return answer(e ?? sayPackages((r.result as any).esperando_en_caseta as WaitingPackage[], deps.today()), s);
      }
      case "SaldoIntent": {
        const r = await deps.tool(who, me, "mi_estado_de_cuenta", {});
        const e = errorOf(r);
        return answer(e ?? sayBalance(r.result as Account, deps.today()), s);
      }
      case "ReservarIntent":
        return await book(req.intent, who, me, s, deps);
      case "AMAZON.YesIntent": {
        if (!s.pending) return out({ text: EXAMPLES, ask: "¿Qué necesitas?", session: { open: true } });
        const r = await deps.run(who, s.pending);
        if (r.ok) return answer(`Listo, quedó reservado ${s.said ?? ""}`.trim() + (s.pay ? ". Tienes un día para pagar desde tu app, o se libera el espacio." : ". Lo ves en tu app."), { open: s.open });
        return answer(`No se pudo reservar. ${clean(r.message)}`, { open: s.open });
      }
      case "AMAZON.NoIntent":
        if (s.pending) return answer("Está bien, no reservé nada.", { open: s.open });
        return out({ text: "Hasta luego.", end: true });
      case "AMAZON.HelpIntent":
        return out({ text: `${EXAMPLES} Por ejemplo: aparta el asador el sábado a las 3 de la tarde.`, ask: "¿Qué necesitas?", session: { ...s, open: true } });
      default:
        // Mid-booking, repeat the open question instead of starting over
        if (s.pending) return out({ text: "Dime sí o no.", ask: `¿Reservo ${s.said}?`, session: s });
        return out({ text: `No te entendí. ${EXAMPLES}`, ask: "¿Qué necesitas?", session: { open: true } });
    }
  } catch (err) {
    console.error("[alexa]", where, err);
    await deps.onFault(String(where ?? "?"), err, who);
    return out({ text: "Algo falló de mi lado. Intenta de nuevo en un momento, o usa la app.", end: true });
  }
}

/** One-shot questions end; if the person opened the skill, it waits for another. */
function answer(text: string, s: Session) {
  return s.open ? out({ text, ask: "¿Algo más?", session: { open: true } }) : out({ text, end: true });
}

const errorOf = (r: ToolOutcome): string | null => {
  const e = (r.result as any)?.error;
  return e ? clean(e).slice(0, 200) : null;
};

const slotOf = (intent: any, k: string): string | undefined => {
  const sl = intent?.slots?.[k];
  // Resolved to a known value when possible ("gym" → "gimnasio")
  const hit = sl?.resolutions?.resolutionsPerAuthority?.find((a: any) => a?.status?.code === "ER_SUCCESS_MATCH");
  return hit?.values?.[0]?.value?.name ?? sl?.value ?? undefined;
};

async function book(intent: any, who: Identity, me: Me, s: Session, deps: Deps) {
  const today = deps.today();
  const keep: Session = { open: s.open };
  const elicit = (slot: string, text: string) => out({ text, ask: "", elicit: { slot, intent }, session: keep });

  const listed = await deps.tool(who, me, "amenidades", {});
  const bad = errorOf(listed);
  if (bad) return answer(bad, s);
  const all = ((listed.result as Amenity[]) ?? []).filter((a) => a.estado !== "OUT_OF_SERVICE" && a.estado !== "fuera de servicio");
  if (!all.length) return answer("Tu edificio todavía no tiene amenidades para reservar.", s);
  const names = () => joinEs(all.slice(0, 6).map((a) => clean(a.nombre)));

  const said = slotOf(intent, "amenidad");
  const options = matchAmenities(all, said);
  if (!said) return elicit("amenidad", `¿Qué quieres apartar? Tienes ${names()}.`);
  if (!options.length) return elicit("amenidad", `No encontré ${clean(said)}. Tienes ${names()}. ¿Cuál quieres?`);

  const date = slotOf(intent, "fecha");
  if (!date) return elicit("fecha", `¿Para qué día quieres ${clean(options[0].nombre)}?`);
  if (!isDay(date)) return elicit("fecha", "¿Qué día exactamente? Por ejemplo, el sábado.");
  if (date < today) return elicit("fecha", "Esa fecha ya pasó. ¿Para qué otro día?");
  const day = sayDay(date, today);

  // "El asador" may be several: use the first one that is free at that time
  const time = slotOf(intent, "hora");
  const tried = await Promise.all(
    options.slice(0, 4).map(async (a) => {
      const r = await deps.tool(who, me, "disponibilidad_amenidad", { amenityId: a.id, fecha: date });
      const slots = Array.isArray(r.result) ? (r.result as Slot[]) : [];
      const free = !!a.forma_de_reserva?.startsWith("horario libre");
      const fullDay = !!a.forma_de_reserva?.startsWith("día completo");
      return { a, slots, free, pick: free ? pickHour(slots, time) : pickSlot(slots, fullDay ? null : time) };
    }),
  );
  const best = tried.find((t) => t.pick.kind === "slot") ?? tried.find((t) => t.slots.some((x) => x.lugares_libres > 0)) ?? tried[0];
  const label = clean(best.a.nombre);
  const free = best.slots.filter((x) => x.lugares_libres > 0);
  if (!best.slots.length) return elicit("fecha", `${label} no abre ${day}. ¿Para qué otro día?`);
  if (!free.length) return elicit("fecha", `${label} ya no tiene lugar ${day}. ¿Para qué otro día?`);
  if (best.pick.kind === "full") return elicit("hora", `${label} está ocupado ${atTime(best.pick.slot.inicio)}. ${day === "hoy" ? "Hoy" : "Ese día"} queda ${saySlots(free)}. ¿A qué hora lo quieres?`);
  if (best.pick.kind === "none") return elicit("hora", `A esa hora no hay lugar. Está libre ${saySlots(free)}. ¿A qué hora lo quieres?`);
  if (best.pick.kind === "choose") return elicit("hora", `${label} tiene lugar ${day} ${saySlots(best.pick.slots)}. ¿A qué hora lo quieres?`);

  const slot = best.pick.slot;
  const prop = await deps.tool(who, me, "proponer_reserva", { amenityId: best.a.id, fecha: date, horaInicio: slot.inicio, ...(best.free ? { horaFin: slot.fin } : {}) });
  if (!prop.action) return answer(errorOf(prop) ?? "No pude preparar la reserva.", s);
  const phrase = `${label} ${day}, ${sayRange(slot.inicio, slot.fin)}`;
  return out({ text: `${label} está libre ${day}, ${sayRange(slot.inicio, slot.fin)}.${best.a.costo ? ` Cuesta ${pesos(best.a.costo)}.` : ""}`, ask: "¿Lo reservo?", session: { ...keep, pending: prop.action, said: phrase, ...(best.a.costo ? { pay: true } : {}) } });
}

/** Alexa response envelope. */
function out(r: Reply) {
  const speech = [r.text, r.ask].filter(Boolean).join(" ");
  const ask = r.ask !== undefined;
  return {
    version: "1.0",
    sessionAttributes: r.session ?? {},
    response: {
      outputSpeech: { type: "PlainText", text: speech },
      ...(ask ? { reprompt: { outputSpeech: { type: "PlainText", text: r.ask || r.text } } } : {}),
      ...(r.card ? { card: { type: r.card } } : {}),
      ...(r.elicit ? { directives: [{ type: "Dialog.ElicitSlot", slotToElicit: r.elicit.slot, updatedIntent: r.elicit.intent }] } : {}),
      shouldEndSession: !ask,
    },
  };
}
