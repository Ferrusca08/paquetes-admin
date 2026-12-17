/**
 * Who can act, and which units have an active app account.
 *
 * "Active account" = at least one resident of the unit has a Cognito user that
 * is enabled and CONFIRMED (they set their password, i.e. they have logged in
 * at least once). Invited-but-never-logged-in users stay in
 * FORCE_CHANGE_PASSWORD; they never saw their pickup code in the app, so their
 * packages are handed over with an on-screen signature instead.
 */
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { docClient } from "./dynamo-client.js";
import { TABLE_NAME, PK } from "./constants.js";
import type { AppSyncResolverEvent, ResidentItem } from "./types.js";
import { UnauthorizedError } from "./errors.js";

const cognito = new CognitoIdentityProviderClient({});
const USER_POOL_ID = process.env.USER_POOL_ID || "";

export function callerGroups(event: AppSyncResolverEvent<any>): string[] {
  const id = (event.identity || {}) as { groups?: string[]; claims?: Record<string, unknown> };
  if (Array.isArray(id.groups)) return id.groups;
  const c = id.claims?.["cognito:groups"];
  if (Array.isArray(c)) return c as string[];
  if (typeof c === "string") return c.split(",");
  return [];
}

/** Guards and admins only; a guard may only act on their own building. */
export function requireStaff(event: AppSyncResolverEvent<any>, buildingId: string) {
  const groups = callerGroups(event);
  if (!groups.includes("guardias") && !groups.includes("admins")) {
    throw new UnauthorizedError("requires a guard or admin account");
  }
  const own = ((event.identity as any)?.claims || {})["custom:buildingId"];
  if (!groups.includes("admins") && typeof own === "string" && own && own !== buildingId) {
    throw new UnauthorizedError("not your building");
  }
}

/** Every resident of the building (paginated). */
export async function listBuildingResidents(buildingId: string): Promise<ResidentItem[]> {
  const out: ResidentItem[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
        ExpressionAttributeValues: { ":pk": PK.building(buildingId), ":sk": "RES#" },
        ExclusiveStartKey: start,
      }),
    );
    out.push(...((r.Items as ResidentItem[]) || []));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

async function isActiveUser(r: ResidentItem): Promise<boolean> {
  const username = r.email || r.cognitoUserId;
  if (!username || !USER_POOL_ID) return false;
  try {
    const u = await cognito.send(
      new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: username }),
    );
    return u.Enabled !== false && u.UserStatus === "CONFIRMED";
  } catch (e: any) {
    if (e?.name === "UserNotFoundException") return false;
    throw e;
  }
}

/** True when any of these residents has an active app account. */
export async function anyActiveAccount(residents: ResidentItem[]): Promise<boolean> {
  const candidates = residents.filter((r) => r.cognitoUserId || r.email);
  const results = await Promise.all(candidates.map(isActiveUser));
  return results.some(Boolean);
}

export async function unitHasActiveAccount(buildingId: string, unitId: string): Promise<boolean> {
  const residents = (await listBuildingResidents(buildingId)).filter((r) => r.unitId === unitId);
  return anyActiveAccount(residents);
}

/**
 * Emails and subs of every enabled, CONFIRMED user in the pool — one paginated
 * call instead of one AdminGetUser per resident (for building-wide lists).
 */
export async function activeAccountKeys(): Promise<Set<string>> {
  const keys = new Set<string>();
  if (!USER_POOL_ID) return keys;
  let token: string | undefined;
  do {
    const r = await cognito.send(
      new ListUsersCommand({
        UserPoolId: USER_POOL_ID,
        Filter: 'cognito:user_status = "CONFIRMED"',
        Limit: 60,
        PaginationToken: token,
      }),
    );
    for (const u of r.Users || []) {
      if (u.Enabled === false) continue;
      for (const a of u.Attributes || []) {
        if ((a.Name === "email" || a.Name === "sub") && a.Value) keys.add(a.Value.toLowerCase());
      }
      if (u.Username) keys.add(u.Username.toLowerCase());
    }
    token = r.PaginationToken;
  } while (token);
  return keys;
}

export function isActiveIn(keys: Set<string>, r: ResidentItem): boolean {
  return (!!r.email && keys.has(r.email.toLowerCase())) || (!!r.cognitoUserId && keys.has(r.cognitoUserId.toLowerCase()));
}
