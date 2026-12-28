/**
 * Cognito logins: creating them and sending (or re-sending) the invitation.
 */
import {
  CognitoIdentityProviderClient,
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  AdminUpdateUserAttributesCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "../shared/dynamo-client.js";
import { TABLE_NAME, PK, SK } from "../shared/constants.js";
import type { ResidentItem } from "../shared/types.js";
import { ValidationError } from "../shared/errors.js";

const REGION = process.env.AWS_REGION || "us-east-1";
export const USER_POOL_ID = process.env.USER_POOL_ID || "";
export const GROUP_RESIDENTS = "residentes";
export const GROUP_GUARDS = "guardias";
export const cognito = new CognitoIdentityProviderClient({ region: REGION });

/**
 * Creates a Cognito login and assigns it to a group. Returns the user's sub.
 * Sends an invitation email with a temporary password (COGNITO_DEFAULT email).
 */
export async function provisionUser(opts: {
  email: string;
  phone?: string | null;
  fullName: string;
  group: string;
  attributes?: Record<string, string | undefined>;
  /** Create the login without emailing it (bulk imports invite later, in groups). */
  silent?: boolean;
}): Promise<string> {
  if (!USER_POOL_ID) {
    throw new Error("USER_POOL_ID is not configured");
  }
  const userAttributes: { Name: string; Value: string }[] = [
    { Name: "email", Value: opts.email },
    { Name: "email_verified", Value: "true" },
    { Name: "name", Value: opts.fullName },
  ];
  // phone_number must be E.164 (e.g. +5215512345678) or Cognito rejects it.
  if (opts.phone && /^\+\d{8,15}$/.test(opts.phone)) {
    userAttributes.push({ Name: "phone_number", Value: opts.phone });
  }
  for (const [k, v] of Object.entries(opts.attributes || {})) {
    if (v) userAttributes.push({ Name: k, Value: v });
  }
  const created = await cognito.send(
    new AdminCreateUserCommand({
      UserPoolId: USER_POOL_ID,
      Username: opts.email,
      UserAttributes: userAttributes,
      ...(opts.silent ? { MessageAction: "SUPPRESS" as const } : { DesiredDeliveryMediums: ["EMAIL" as const] }),
    }),
  );
  await cognito.send(
    new AdminAddUserToGroupCommand({
      UserPoolId: USER_POOL_ID,
      Username: opts.email,
      GroupName: opts.group,
    }),
  );
  const sub = created.User?.Attributes?.find((a) => a.Name === "sub")?.Value;
  return sub || opts.email;
}

/**
 * Sends the invitation (new temporary password) to a resident who has not
 * signed in, creating the login if it is missing.
 */
export async function inviteResident(r: ResidentItem): Promise<void> {
  if (!r.email) throw new ValidationError("El residente no tiene correo. Agrégalo para enviarle la invitación.");
  let sub = r.cognitoUserId;
  try {
    const u = await cognito.send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: r.email }));
    if (u.UserStatus === "CONFIRMED") throw new ValidationError("Este residente ya activó su cuenta.");
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: USER_POOL_ID,
        Username: r.email,
        MessageAction: "RESEND",
        DesiredDeliveryMediums: ["EMAIL"],
      }),
    );
  } catch (e: any) {
    if (e?.name !== "UserNotFoundException") throw e;
    sub = await provisionUser({
      email: r.email,
      phone: r.phone,
      fullName: r.fullName,
      group: GROUP_RESIDENTS,
      attributes: { "custom:buildingId": r.buildingId, "custom:residentId": r.id },
    });
  }
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: PK.building(r.buildingId), SK: SK.resident(r.id) },
      UpdateExpression: sub ? "SET cognitoUserId = :s REMOVE invitePending" : "REMOVE invitePending",
      ConditionExpression: "attribute_exists(PK)",
      ...(sub ? { ExpressionAttributeValues: { ":s": sub } } : {}),
    }),
  );
}

/** The login that belongs to this resident, if any (never someone else's with the same email). */
export async function residentLogin(r: ResidentItem): Promise<{ username: string; active: boolean } | null> {
  const username = r.cognitoUserId || r.email;
  if (!username || !USER_POOL_ID) return null;
  try {
    const u = await cognito.send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: username }));
    const attr = (n: string) => u.UserAttributes?.find((a) => a.Name === n)?.Value;
    if (attr("custom:residentId") !== r.id || attr("custom:buildingId") !== r.buildingId) return null;
    return { username: u.Username || username, active: u.UserStatus === "CONFIRMED" };
  } catch (e: any) {
    if (e?.name === "UserNotFoundException") return null;
    throw e;
  }
}

/**
 * The email is how the resident signs in: changing it on file must change the
 * login too. Returns true when an invitation has to be sent to the new address.
 */
export async function changeLoginEmail(r: ResidentItem, email: string | null): Promise<boolean> {
  const login = await residentLogin(r);
  if (!email) {
    if (login?.active) throw new ValidationError("Este residente ya usa la app con ese correo. Cámbialo por otro en lugar de borrarlo.");
    if (login) await cognito.send(new AdminDeleteUserCommand({ UserPoolId: USER_POOL_ID, Username: login.username }));
    return false;
  }
  const taken = await cognito
    .send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: email }))
    .then((u) => u.Username !== login?.username, (e: any) => { if (e?.name === "UserNotFoundException") return false; throw e; });
  if (taken) throw new ValidationError("Ese correo ya tiene cuenta en UrbantIA. Usa otro.");
  if (!login) return true; // the login is created when the invitation is sent
  await cognito.send(
    new AdminUpdateUserAttributesCommand({
      UserPoolId: USER_POOL_ID,
      Username: login.username,
      UserAttributes: [{ Name: "email", Value: email }, { Name: "email_verified", Value: "true" }],
    }),
  );
  return !login.active;
}
