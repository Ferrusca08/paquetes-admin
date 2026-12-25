/**
 * Who is talking: the Cognito access token Alexa sends after account linking.
 *
 * The token is checked here (signature, issuer, client, expiry) because Alexa
 * just forwards it. Building and resident are not in an access token, so they
 * are read from Cognito, which also catches accounts disabled since then.
 */
import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { AdminGetUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";

const POOL = process.env.USER_POOL_ID || "";
const CLIENT_ID = process.env.ALEXA_CLIENT_ID || "";
const REGION = POOL.split("_")[0];
const ISSUER = `https://cognito-idp.${REGION}.amazonaws.com/${POOL}`;
const cognito = new CognitoIdentityProviderClient({ region: REGION || undefined });

export interface Identity {
  sub: string;
  username: string;
  groups: string[];
  claims: Record<string, unknown>;
}

let keys: Map<string, KeyObject> | null = null;
async function keyFor(kid: string): Promise<KeyObject | undefined> {
  if (!keys?.has(kid)) {
    const r = await fetch(`${ISSUER}/.well-known/jwks.json`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(`JWKS ${r.status}`);
    const body = (await r.json()) as { keys: (JsonWebKey & { kid: string })[] };
    keys = new Map(body.keys.map((k) => [k.kid, createPublicKey({ key: k, format: "jwk" })]));
  }
  return keys.get(kid);
}

const part = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

/** The token's payload, or null if it is not a valid access token for this skill. */
export async function verifyToken(token: string, now = Date.now()): Promise<Record<string, any> | null> {
  const [h, p, s, extra] = token.split(".");
  if (!h || !p || !s || extra !== undefined || !POOL || !CLIENT_ID) return null;
  let head: any, body: any;
  try {
    head = part(h);
    body = part(p);
  } catch {
    return null;
  }
  if (head?.alg !== "RS256" || typeof head.kid !== "string") return null;
  const key = await keyFor(head.kid);
  if (!key || !verify("RSA-SHA256", Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url"))) return null;
  if (body.iss !== ISSUER || body.token_use !== "access" || body.client_id !== CLIENT_ID) return null;
  if (typeof body.exp !== "number" || body.exp * 1000 <= now) return null;
  return body;
}

export async function identify(token?: string | null): Promise<Identity | null> {
  if (!token) return null;
  const t = await verifyToken(token);
  if (!t?.sub || !t.username) return null;
  try {
    const u = await cognito.send(new AdminGetUserCommand({ UserPoolId: POOL, Username: t.username }));
    if (u.Enabled === false) return null;
    const attr = Object.fromEntries((u.UserAttributes ?? []).map((a) => [a.Name, a.Value]));
    if (attr.sub !== t.sub) return null;
    const groups: string[] = Array.isArray(t["cognito:groups"]) ? t["cognito:groups"] : [];
    return {
      sub: t.sub,
      username: t.username,
      groups,
      claims: {
        sub: t.sub,
        "cognito:groups": groups,
        "custom:buildingId": attr["custom:buildingId"],
        "custom:residentId": attr["custom:residentId"],
      },
    };
  } catch (e: any) {
    if (e?.name === "UserNotFoundException") return null;
    throw e;
  }
}
