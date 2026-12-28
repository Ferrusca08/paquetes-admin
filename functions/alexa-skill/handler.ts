/**
 * Alexa skill endpoint (custom skill, es-MX). Alexa invokes this Lambda
 * directly: there is no public URL, and only the configured skill may call it
 * (aws_lambda_permission.alexa). See alexa/README.md.
 */
import { invokeAs, runTool, type Me } from "../assistant-resolver/tools.js";
import { logError } from "../shared/errlog.js";
import type { AppSyncResolverEvent } from "../shared/types.js";
import { linkResident, setSubscribed, unlinkAlexa } from "../shared/alexa-links.js";
import { handleSkillEvent, isSkillEvent, linkIdentity } from "./events.js";
import { identify, type Identity } from "./identity.js";
import { handleAlexa, type Deps } from "./skill.js";
import { todayMx } from "./speech.js";

const SKILL_ID = process.env.ALEXA_SKILL_ID || "";

/** The resolvers read the caller from the event, so give them the same shape AppSync does. */
const asEvent = (who: Identity) => ({ identity: who, arguments: {} }) as unknown as AppSyncResolverEvent<any>;

const deps: Deps = {
  identify,
  async profile(who) {
    const buildingId = who.claims["custom:buildingId"], residentId = who.claims["custom:residentId"];
    if (!who.groups.includes("residentes") || !buildingId || !residentId) return null;
    const p = await invokeAs(asEvent(who), "admin-resolver", "getMyProfile", {});
    if (!p.ok) throw new Error(p.message);
    if (!p.data) return null;
    return {
      buildingId: String(buildingId), residentId: String(residentId), unitId: p.data.unitId,
      unitNumber: p.data.unitNumber, towerName: p.data.towerName, fullName: p.data.fullName,
    } satisfies Me;
  },
  tool: (who, me, name, input) => runTool(asEvent(who), me, name, input),
  async run(who, a) {
    // The session comes back through Alexa: accept only the one mutation this skill offers.
    if (a.fn !== "amenities-resolver" || a.field !== "createReservation") return { ok: false, message: "Acción no permitida." };
    const r = await invokeAs(asEvent(who), a.fn, a.field, a.args, "Mutation");
    return r.ok ? { ok: true } : { ok: false, message: r.message };
  },
  onFault: (where, err: any, who) =>
    logError({
      buildingId: (who?.claims["custom:buildingId"] as string) || null, source: "server", where: `alexa.${where}`,
      code: err?.code || err?.name || "Error", message: err?.message || String(err), role: who ? "resident" : null, userId: who?.sub || null,
      detail: typeof err?.stack === "string" ? err.stack.split("\n").slice(0, 6).join("\n") : null,
    }),
  today: () => todayMx(),
};

export const handler = async (event: any) => {
  const app = event?.context?.System?.application?.applicationId ?? event?.session?.application?.applicationId;
  // Empty until the skill exists; until then only people with access to the AWS account can invoke this.
  if (SKILL_ID && app !== SKILL_ID) throw new Error("Unknown skill");
  if (isSkillEvent(event)) {
    await handleSkillEvent(event, { identify, link: linkResident, subscribe: setSubscribed, unlink: unlinkAlexa });
    return {};
  }
  // Remember whose Echo this is, so notices can reach it. Never at the cost of the answer.
  const seen: { who: Identity | null } = { who: null };
  const reply = await handleAlexa(event, { ...deps, identify: async (t) => (seen.who = await identify(t)) });
  await linkIdentity(event?.context?.System?.user?.userId, seen.who, { link: linkResident }).catch((e) => console.error("[alexa] link", e));
  return reply;
};
