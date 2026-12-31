// Conversation tests for the Alexa skill (no network). Run: npm run test:alexa
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleAlexa, type Deps } from "../alexa-skill/skill.ts";
import { handleSkillEvent, isSkillEvent, linkIdentity } from "../alexa-skill/events.ts";
import { messageAlert } from "../send-notification/alexa.ts";
import { matchAmenities, pesos, pickSlot, sayBalance, sayDay, sayPackages, sayRange, sayTime } from "../alexa-skill/speech.ts";

const TODAY = "2026-12-25"; // viernes
const AM = [
  { id: "al", nombre: "Alberca" }, { id: "a1", nombre: "Asador 1" }, { id: "a2", nombre: "Asador 2" },
  { id: "sf", nombre: "Salón de fiestas" }, { id: "pd", nombre: "Cancha de pádel", estado: "OUT_OF_SERVICE" },
];
const turn = (inicio: string, fin: string, lugares_libres = 1) => ({ inicio, fin, lugares_libres });
const DAY = [turn("12:00", "15:00", 0), turn("15:00", "18:00"), turn("18:00", "21:00")];

function rig(over: Partial<Record<string, any>> = {}) {
  const ran: any[] = [], faults: string[] = [];
  const who = { sub: "s", username: "u", groups: ["residentes"], claims: { "custom:buildingId": "B", "custom:residentId": "R" } };
  const deps: Deps = {
    identify: async (t) => (t === "ok" ? who : null),
    profile: async () => (over.profile === null ? null : { buildingId: "B", residentId: "R", unitId: "U", fullName: "Ana Torres Ruiz" }),
    tool: async (_w, _m, name, input) => {
      if (over.boom) throw new Error("boom");
      if (name === "mis_paquetes") return { result: over.paquetes ?? { esperando_en_caseta: [{ paqueteria: "Amazon", llego: TODAY }] } };
      if (name === "mi_estado_de_cuenta") return { result: over.saldo ?? { saldo_pendiente: 0 } };
      if (name === "amenidades") return { result: over.amenidades ?? AM };
      if (name === "disponibilidad_amenidad") return { result: (over.slots ?? { a1: DAY.map((s) => ({ ...s, lugares_libres: 0 })), a2: DAY, al: [], sf: [turn("10:00", "22:00")] })[input.amenityId] ?? [] };
      if (name === "proponer_reserva") return { result: {}, action: { id: "x", type: "RESERVA", summary: "", fn: "amenities-resolver", field: "createReservation", args: { input }, status: "PENDING", createdAt: "" } as any };
      throw new Error(name);
    },
    run: async (_w, a) => { ran.push(a); return over.run ?? { ok: true }; },
    onFault: async (w) => { faults.push(w); },
    today: () => TODAY,
  };
  const say = (name: string | null, slots: Record<string, string> = {}, attributes: any = {}, token: string | null = "ok") =>
    handleAlexa({
      session: { attributes },
      context: { System: { user: { accessToken: token ?? undefined } } },
      request: name ? { type: "IntentRequest", intent: { name, slots: Object.fromEntries(["amenidad", "fecha", "hora"].map((k) => [k, { name: k, value: slots[k] }])) } } : { type: "LaunchRequest" },
    }, deps) as Promise<any>;
  return { say, ran, faults };
}
const text = (r: any) => r.response.outputSpeech.text as string;
const asks = (r: any) => r.response.directives?.[0]?.slotToElicit;

test("times and days are said the way people say them", () => {
  assert.equal(sayTime("15:00"), "3 de la tarde");
  assert.equal(sayTime("07:30"), "7 y media de la mañana");
  assert.equal(sayRange("15:00", "18:00"), "de 3 a 6 de la tarde");
  assert.equal(sayRange("10:00", "13:00"), "de 10 de la mañana a 1 de la tarde");
  assert.deepEqual(["2026-12-25", "2026-12-26", "2026-12-24", "2026-12-28", "2027-01-14"].map((d) => sayDay(d, TODAY)), ["hoy", "mañana", "ayer", "el lunes", "el 14 de enero"]);
  assert.equal(pesos(2400), "2400 pesos");
  assert.equal(pesos(1850.5), "1850 pesos con 50 centavos");
});

test("a time means the turn that contains it; 3 is the afternoon if there is no turn at 3 am", () => {
  const got = (t?: string) => { const p: any = pickSlot(DAY, t); return p.slot ? `${p.kind} ${p.slot.inicio}` : `${p.kind} ${(p.slots ?? []).length}`; };
  assert.equal(got("15:00"), "slot 15:00");
  assert.equal(got("03:00"), "slot 15:00");
  assert.equal(got("16:30"), "slot 15:00");
  assert.equal(got("13:00"), "full 12:00");
  assert.equal(got("09:00"), "none 0"); // 9 pm is closing time, not a turn
});

test("amenities are found by everyday names", () => {
  const ids = (s: string) => matchAmenities(AM, s).map((a) => a.id);
  assert.deepEqual(ids("piscina"), ["al"]);
  assert.deepEqual(ids("el asador"), ["a1", "a2"]);
  assert.deepEqual(ids("asador 2"), ["a2"]);
  assert.deepEqual(ids("salón de eventos"), ["sf"]);
  assert.deepEqual(ids("elevador"), []);
});

test("packages", () => {
  assert.equal(sayPackages([], TODAY), "No tienes paquetes en caseta.");
  assert.match(sayPackages([{ paqueteria: "Amazon", llego: TODAY }], TODAY), /un paquete en caseta de Amazon, que llegó hoy/);
  assert.match(sayPackages([{ paqueteria: "DHL", llego: "2026-12-24" }, { paqueteria: null, llego: null }], TODAY), /2 paquetes en caseta: uno de DHL, que llegó ayer, y uno sin paquetería/);
});

test("balance: up to date, due, overdue and in favour", () => {
  assert.match(sayBalance({ saldo_pendiente: 0 }, TODAY), /al corriente/);
  assert.match(sayBalance({ saldo_pendiente: -300 }, TODAY), /300 pesos a favor/);
  const c = (vence: string) => ({ total: 2400, pagado: 0, estatus: "PENDING", vence });
  assert.match(sayBalance({ saldo_pendiente: 2400, cargos: [c("2027-01-10")] }, TODAY), /Debes 2400 pesos\. Vence el 10 de enero/);
  assert.match(sayBalance({ saldo_pendiente: 4800, cargos: [c("2026-12-10"), c("2026-11-10")] }, TODAY), /de 2 cargos\. Venció el 10 de noviembre/);
});

test("without a linked account it asks to link and does nothing else", async () => {
  const r = await rig().say("PaquetesIntent", {}, {}, null);
  assert.equal(r.response.card.type, "LinkAccount");
  assert.equal(r.response.shouldEndSession, true);
});

test("accounts that are not residents are turned away", async () => {
  assert.match(text(await rig({ profile: null }).say("SaldoIntent")), /solo puedo ayudar a residentes/);
});

test("one-shot questions end; an opened skill keeps listening", async () => {
  const t = rig();
  assert.equal((await t.say("PaquetesIntent")).response.shouldEndSession, true);
  const open = await t.say(null);
  assert.match(text(open), /^Hola, Ana\./);
  const next = await t.say("PaquetesIntent", {}, open.sessionAttributes);
  assert.equal(next.response.shouldEndSession, false);
  assert.match(text(next), /¿Algo más\?$/);
});

test("booking in one sentence: free turn of the free grill, booked only after yes", async () => {
  const t = rig();
  const r = await t.say("ReservarIntent", { amenidad: "asador", fecha: "2026-12-26", hora: "15:00" });
  assert.equal(text(r), "Asador 2 está libre mañana, de 3 a 6 de la tarde. ¿Lo reservo?");
  assert.equal(t.ran.length, 0);
  const yes = await t.say("AMAZON.YesIntent", {}, r.sessionAttributes);
  assert.equal(text(yes), "Listo, quedó reservado Asador 2 mañana, de 3 a 6 de la tarde. Lo ves en tu app.");
  assert.deepEqual(t.ran[0].args.input, { amenityId: "a2", fecha: "2026-12-26", horaInicio: "15:00" });
  assert.equal(yes.sessionAttributes.pending, undefined);
});

test("saying no, stopping or mumbling never books", async () => {
  for (const intent of ["AMAZON.NoIntent", "AMAZON.StopIntent", "AMAZON.CancelIntent", "AMAZON.FallbackIntent"]) {
    const t = rig(), r = await t.say("ReservarIntent", { amenidad: "asador", fecha: "2026-12-26", hora: "15:00" });
    await t.say(intent, {}, r.sessionAttributes);
    assert.equal(t.ran.length, 0, intent);
  }
  const t = rig(); await t.say("AMAZON.YesIntent"); assert.equal(t.ran.length, 0, "yes with nothing pending");
});

test("asks for exactly what is missing", async () => {
  const t = rig(), q = async (s: any) => { const r = await t.say("ReservarIntent", s); return [asks(r), text(r)]; };
  assert.deepEqual(await q({}), ["amenidad", "¿Qué quieres apartar? Tienes Alberca, Asador 1, Asador 2 y Salón de fiestas."]);
  assert.equal((await q({ amenidad: "elevador" }))[0], "amenidad");
  assert.equal((await q({ amenidad: "asador" }))[0], "fecha");
  assert.equal((await q({ amenidad: "asador", fecha: "2026-W52-WE" }))[0], "fecha");
  assert.match((await q({ amenidad: "asador", fecha: "2026-12-20" }))[1], /ya pasó/);
  assert.match((await q({ amenidad: "alberca", fecha: "2026-12-26" }))[1], /no abre mañana/);
  assert.deepEqual(await q({ amenidad: "asador", fecha: "2026-12-26" }), ["hora", "Asador 2 tiene lugar mañana de 3 a 6 de la tarde o de 6 a 9 de la noche. ¿A qué hora lo quieres?"]);
  assert.match((await q({ amenidad: "asador 2", fecha: "2026-12-26", hora: "13:00" }))[1], /está ocupado/);
});

test("an amenity out of service is not offered", async () => {
  assert.equal(asks(await rig().say("ReservarIntent", { amenidad: "pádel", fecha: "2026-12-26" })), "amenidad");
});

test("someone else took it meanwhile", async () => {
  const t = rig({ run: { ok: false, message: "Ese horario ya está reservado" } });
  const r = await t.say("ReservarIntent", { amenidad: "salón", fecha: "2026-12-26", hora: "12:00" });
  assert.match(text(await t.say("AMAZON.YesIntent", {}, r.sessionAttributes)), /No se pudo reservar\. Ese horario ya está reservado/);
});

test("modules not contracted and server failures are spoken, not thrown", async () => {
  assert.match(text(await rig({ paquetes: { error: "Tu edificio no tiene contratado el módulo Paquetes." } }).say("PaquetesIntent")), /no tiene contratado/);
  const t = rig({ boom: true });
  assert.match(text(await t.say("SaldoIntent")), /Algo falló/);
  assert.deepEqual(t.faults, ["SaldoIntent"]);
});

test("the voice model matches the code", () => {
  const m = JSON.parse(readFileSync("../alexa/skill-package/interactionModels/custom/es-MX.json", "utf8")).interactionModel;
  const names = m.languageModel.intents.map((i: any) => i.name);
  for (const n of ["PaquetesIntent", "SaldoIntent", "ReservarIntent", "AMAZON.YesIntent", "AMAZON.NoIntent"]) assert.ok(names.includes(n), n);
  const slots = m.languageModel.intents.find((i: any) => i.name === "ReservarIntent").slots.map((s: any) => s.name);
  assert.deepEqual(slots, ["amenidad", "fecha", "hora"]);
  for (const i of m.languageModel.intents) for (const s of i.samples) assert.match(s, /^[a-záéíóúñü{} ]+$/, s);
});

test("notices: turning them on, linking the account and disabling the skill", async () => {
  const did: any[] = [];
  const resident = { sub: "s", username: "u", groups: ["residentes"], claims: { "custom:buildingId": "B", "custom:residentId": "R" } };
  const deps = {
    identify: async (t?: string | null) => (t === "ok" ? resident : null),
    link: async (...a: any[]) => { did.push(["link", ...a]); },
    subscribe: async (...a: any[]) => { did.push(["subscribe", ...a]); },
    unlink: async (...a: any[]) => { did.push(["unlink", ...a]); },
  };
  const ev = (type: string, body?: any) => ({ context: { System: { user: { userId: "U1" } } }, request: { type: `AlexaSkillEvent.${type}`, timestamp: "2026-12-26T10:00:00Z", body } });
  assert.equal(isSkillEvent(ev("SkillDisabled")), true);
  assert.equal(isSkillEvent({ request: { type: "LaunchRequest" } }), false);
  await handleSkillEvent(ev("ProactiveSubscriptionChanged", { subscriptions: [{ eventName: "AMAZON.MessageAlert.Activated" }] }), deps);
  await handleSkillEvent(ev("ProactiveSubscriptionChanged", { subscriptions: [] }), deps);
  await handleSkillEvent(ev("SkillAccountLinked", { accessToken: "ok" }), deps);
  await handleSkillEvent(ev("SkillAccountLinked", { accessToken: "malo" }), deps);
  await handleSkillEvent(ev("SkillDisabled"), deps);
  await linkIdentity("U1", { ...resident, groups: ["guardias"] }, deps);
  assert.deepEqual(did, [
    ["subscribe", "U1", true, "2026-12-26T10:00:00.000Z"], ["subscribe", "U1", false, "2026-12-26T10:00:00.000Z"],
    ["link", "U1", "B", "R"], ["unlink", "U1"],
  ]);
});

test("notices go to one person and never carry the pickup code", () => {
  const m = messageAlert({ userId: "U1", from: "caseta Tres Lagos", referenceId: "pkg-1", now: Date.parse("2026-12-26T10:00:00Z") });
  assert.deepEqual(m.relevantAudience, { type: "Unicast", payload: { user: "U1" } });
  assert.equal(m.expiryTime, "2026-12-27T09:00:00.000Z");
  assert.deepEqual(m.event.payload, { state: { status: "UNREAD", freshness: "NEW" }, messageGroup: { creator: { name: "caseta Tres Lagos" }, count: 1 } });
});

test("amenities without turns: one hour from the time said; full day needs no hour", async () => {
  const amenidades = [{ id: "al", nombre: "Alberca", estado: "disponible", forma_de_reserva: "horario libre: x" }, { id: "sf", nombre: "Salón de fiestas", estado: "disponible", forma_de_reserva: "día completo: x" }];
  const slots = { al: [{ inicio: "08:00", fin: "20:00", lugares_libres: 3 }], sf: [{ inicio: "10:00", fin: "22:00", lugares_libres: 1 }] };
  const t = rig({ amenidades, slots });
  const r = await t.say("ReservarIntent", { amenidad: "alberca", fecha: "2026-12-26", hora: "16:00" });
  assert.deepEqual(r.sessionAttributes.pending.args.input, { amenityId: "al", fecha: "2026-12-26", horaInicio: "16:00", horaFin: "17:00" });
  const f = await t.say("ReservarIntent", { amenidad: "salón", fecha: "2026-12-26" });
  assert.equal(f.sessionAttributes.pending.args.input.amenityId, "sf");
});

test("amenities that cost: says the price before and the deadline after", async () => {
  const t = rig({ amenidades: [{ id: "sf", nombre: "Salón de fiestas", estado: "disponible", forma_de_reserva: "día completo: x", costo: 1500 }], slots: { sf: [{ inicio: "10:00", fin: "22:00", lugares_libres: 1 }] } });
  const r = await t.say("ReservarIntent", { amenidad: "salón", fecha: "2026-12-26" });
  assert.match(text(r), /Cuesta/);
  assert.match(text(await t.say("AMAZON.YesIntent", {}, r.sessionAttributes)), /un día para pagar/);
});
