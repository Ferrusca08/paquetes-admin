/**
 * Package notices on Alexa (Proactive Events API).
 *
 * Alexa does not allow free text. The template used here reads "you have a new
 * message from <who>", so the notice says who (the booth) and the resident asks
 * the skill for the details. The pickup code is never sent: anyone in the
 * room could hear it.
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const PARAM = process.env.ALEXA_EVENTS_PARAM || "";
const STAGE = process.env.ALEXA_EVENTS_STAGE || "development";
const URL_EVENTS = `https://api.amazonalexa.com/v1/proactiveEvents${STAGE === "development" ? "/stages/development" : ""}`;
const HOUR = 3600_000;

export function messageAlert(o: { userId: string; from: string; referenceId: string; now?: number }) {
  const now = o.now ?? Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  return {
    timestamp: iso(now),
    referenceId: o.referenceId,
    expiryTime: iso(now + 23 * HOUR),
    event: {
      name: "AMAZON.MessageAlert.Activated",
      payload: {
        state: { status: "UNREAD", freshness: "NEW" },
        messageGroup: { creator: { name: o.from }, count: 1 },
      },
    },
    relevantAudience: { type: "Unicast", payload: { user: o.userId } },
  };
}

/** SecureString {"clientId","clientSecret"}, from the skill's Permissions page. Null until it is set. */
let creds: { clientId: string; clientSecret: string } | null = null;
let token: { value: string; until: number } | null = null;
const ssm = new SSMClient({});

async function accessToken(): Promise<string | null> {
  if (token && token.until > Date.now()) return token.value;
  if (!PARAM) return null;
  if (!creds) {
    const raw = (await ssm.send(new GetParameterCommand({ Name: PARAM, WithDecryption: true }))).Parameter?.Value || "";
    if (!raw.startsWith("{")) return null;
    creds = JSON.parse(raw);
  }
  const r = await fetch("https://api.amazon.com/auth/o2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials", scope: "alexa::proactive_events",
      client_id: creds!.clientId, client_secret: creds!.clientSecret,
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) {
    creds = null; // it may have been corrected meanwhile
    throw new Error(`Amazon no aceptó las credenciales de avisos (${r.status})`);
  }
  const b = (await r.json()) as { access_token: string; expires_in: number };
  token = { value: b.access_token, until: Date.now() + (b.expires_in - 60) * 1000 };
  return token.value;
}

/** How many Alexa accounts got it. Throws only when Amazon rejects it for a reason worth fixing. */
export async function sendAlexaNotice(o: { userIds: string[]; from: string; referenceId: string }): Promise<number> {
  const t = o.userIds.length ? await accessToken() : null;
  if (!t) return 0;
  let sent = 0;
  for (const userId of o.userIds) {
    const r = await fetch(URL_EVENTS, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t}` },
      body: JSON.stringify(messageAlert({ userId, from: o.from, referenceId: o.referenceId })),
      signal: AbortSignal.timeout(5000),
    });
    if (r.ok) sent++;
    else if (r.status === 401) { token = null; throw new Error("Alexa rechazó el acceso (401)"); }
    else throw new Error(`Alexa no aceptó el aviso (${r.status}): ${(await r.text()).slice(0, 300)}`);
  }
  return sent;
}
