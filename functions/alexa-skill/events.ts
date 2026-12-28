/**
 * Events Alexa sends outside a conversation: someone turned the skill's
 * notices on or off, linked their account, or disabled the skill.
 */
import type { Identity } from "./identity.js";

export const MESSAGE_ALERT = "AMAZON.MessageAlert.Activated";

export interface EventDeps {
  identify(token?: string | null): Promise<Identity | null>;
  link(userId: string, buildingId: string, residentId: string): Promise<void>;
  subscribe(userId: string, on: boolean, at: string): Promise<void>;
  unlink(userId: string): Promise<void>;
}

export const isSkillEvent = (event: any) => String(event?.request?.type ?? "").startsWith("AlexaSkillEvent.");

export async function linkIdentity(userId: string | undefined, who: Identity | null, deps: Pick<EventDeps, "link">) {
  const b = who?.claims["custom:buildingId"], r = who?.claims["custom:residentId"];
  if (userId && who?.groups.includes("residentes") && b && r) await deps.link(userId, String(b), String(r));
}

export async function handleSkillEvent(event: any, deps: EventDeps): Promise<void> {
  const req = event.request, userId: string | undefined = event.context?.System?.user?.userId;
  if (!userId) return;
  switch (req.type) {
    case "AlexaSkillEvent.ProactiveSubscriptionChanged": {
      const on = (req.body?.subscriptions || []).some((s: any) => s?.eventName === MESSAGE_ALERT);
      return deps.subscribe(userId, on, new Date(req.timestamp || Date.now()).toISOString());
    }
    case "AlexaSkillEvent.SkillAccountLinked":
      return linkIdentity(userId, await deps.identify(req.body?.accessToken), deps);
    case "AlexaSkillEvent.SkillDisabled":
      return deps.unlink(userId);
  }
}
