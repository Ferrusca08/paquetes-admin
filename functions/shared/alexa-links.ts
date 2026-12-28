/**
 * Which Alexa accounts belong to a resident and want notices.
 *
 *   ALEXA#<alexa user id> / META
 *     residentId, buildingId   set when that person talks to the skill or links the account
 *     subscribed, eventAt      set by Alexa when they turn the skill's notices on or off
 *     gsi1pk RES#<residentId>, gsi1sk ALEXA#<...>
 *
 * Both halves arrive separately and in any order; a notice needs the two.
 */
import { DeleteCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "./dynamo-client.js";
import { GSI_NAMES, TABLE_NAME } from "./constants.js";

const key = (userId: string) => ({ PK: `ALEXA#${userId}`, SK: "META" });
const ignoreCondition = (e: any) => { if (e?.name !== "ConditionalCheckFailedException") throw e; };

/** Writes only when the account now belongs to someone else (or is new). */
export async function linkResident(userId: string, buildingId: string, residentId: string): Promise<void> {
  await docClient
    .send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: key(userId),
        UpdateExpression: "SET entityType = :et, buildingId = :b, residentId = :r, gsi1pk = :pk, gsi1sk = :sk",
        ConditionExpression: "attribute_not_exists(residentId) OR residentId <> :r",
        ExpressionAttributeValues: { ":et": "ALEXA_LINK", ":b": buildingId, ":r": residentId, ":pk": `RES#${residentId}`, ":sk": `ALEXA#${userId}` },
      }),
    )
    .catch(ignoreCondition);
}

/** Alexa may deliver these events out of order: only a newer one counts. */
export async function setSubscribed(userId: string, on: boolean, at: string): Promise<void> {
  await docClient
    .send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: key(userId),
        UpdateExpression: "SET entityType = :et, subscribed = :on, eventAt = :at",
        ConditionExpression: "attribute_not_exists(eventAt) OR eventAt <= :at",
        ExpressionAttributeValues: { ":et": "ALEXA_LINK", ":on": on, ":at": at },
      }),
    )
    .catch(ignoreCondition);
}

export async function unlinkAlexa(userId: string): Promise<void> {
  await docClient.send(new DeleteCommand({ TableName: TABLE_NAME, Key: key(userId) }));
}

export async function alexaUsersOf(residentId: string): Promise<{ userId: string; subscribed: boolean }[]> {
  const r = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: GSI_NAMES.GSI1,
      KeyConditionExpression: "gsi1pk = :pk AND begins_with(gsi1sk, :sk)",
      ExpressionAttributeValues: { ":pk": `RES#${residentId}`, ":sk": "ALEXA#" },
    }),
  );
  return (r.Items || []).map((i) => ({ userId: String(i.PK).slice(6), subscribed: !!i.subscribed }));
}

/** The resident moved out or deleted the account. */
export async function unlinkResident(residentId: string): Promise<void> {
  await Promise.all((await alexaUsersOf(residentId)).map((u) => unlinkAlexa(u.userId)));
}
