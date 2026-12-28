/** Logins created by importUnits, against in-memory Cognito and DynamoDB (creates no real user). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { docClient } from "../shared/dynamo-client.js";
import { cognito } from "../admin-resolver/users.js";
import { importUnits, sendPendingInvitations } from "../admin-resolver/import.js";

const db = new Map<string, any>();
const users = new Map<string, any>();
const calls: any[] = [];
let failPut = false, emailQuota = 99;
const err = (name: string) => Object.assign(new Error(name), { name });
const k = (o: any) => `${o.PK}|${o.SK}`;
(docClient as any).send = async (c: any) => {
  const i = c.input, op = c.constructor.name;
  if (op === "GetCommand") return { Item: db.get(k(i.Key)) };
  if (op === "PutCommand") {
    if (failPut && i.Item.entityType === "RESIDENT") throw err("Boom");
    if (i.ConditionExpression && db.has(k(i.Item))) throw err("ConditionalCheckFailedException");
    db.set(k(i.Item), i.Item); return {};
  }
  if (op === "QueryCommand") { const v = i.ExpressionAttributeValues; return { Items: [...db.values()].filter((x) => x.PK === v[":pk"] && x.SK.startsWith(v[":sk"])) }; }
  if (op === "UpdateCommand") { const it = db.get(k(i.Key)); if (/REMOVE invitePending/.test(i.UpdateExpression)) delete it.invitePending; return {}; }
  throw new Error(op);
};
(cognito as any).send = async (c: any) => {
  const i = c.input, op = c.constructor.name; calls.push([op, i]);
  const u = users.get(i.Username);
  if (op === "AdminCreateUserCommand") {
    if (i.MessageAction === "RESEND") { if (emailQuota-- <= 0) throw err("LimitExceededException"); return {}; }
    if (u) throw err("UsernameExistsException");
    const attrs = [...i.UserAttributes, { Name: "sub", Value: `sub-${i.Username}` }];
    users.set(i.Username, { UserAttributes: attrs, UserStatus: "FORCE_CHANGE_PASSWORD", groups: [] });
    return { User: { Attributes: attrs } };
  }
  if (!u) throw err("UserNotFoundException");
  if (op === "AdminAddUserToGroupCommand") { u.groups.push(i.GroupName); return {}; }
  return u;
};
const B = "b1";
db.set("BLDG#b1|META", { PK: "BLDG#b1", SK: "META", id: B });
const residents = () => [...db.values()].filter((x) => x.entityType === "RESIDENT");
const load = (n: number, people: any[]) => importUnits({ buildingId: B, balanceDate: "2026-01-31", units: [{ tower: "A", number: String(n), residents: people }] });

test("creates the login silently, tied to the resident", async () => {
  const r = await load(1, [{ fullName: "Uno Prueba", email: "Uno@x.com" }]);
  assert.equal(r.accounts, 1);
  const [x] = residents();
  assert.equal(calls[0][1].MessageAction, "SUPPRESS");
  const u = users.get("uno@x.com");
  assert.deepEqual(u.groups, ["residentes"]);
  assert.equal(u.UserAttributes.find((a: any) => a.Name === "custom:residentId").Value, x.id);
  assert.deepEqual([x.cognitoUserId, x.invitePending], ["sub-uno@x.com", true]);
});
test("never takes over a login of another building or an administrator", async () => {
  users.set("jefa@x.com", { UserAttributes: [{ Name: "sub", Value: "s" }], UserStatus: "CONFIRMED", groups: ["admins"] });
  users.set("otro@x.com", { UserAttributes: [{ Name: "custom:buildingId", Value: "b2" }, { Name: "custom:residentId", Value: "z" }], UserStatus: "FORCE_CHANGE_PASSWORD", groups: ["residentes"] });
  const r = await load(2, [{ fullName: "Jefa Prueba", email: "jefa@x.com" }, { fullName: "Otro Prueba", email: "otro@x.com" }]);
  assert.deepEqual([r.residents, r.accounts, r.warnings.length], [2, 0, 2]);
  assert.ok(residents().filter((x) => /Jefa|Otro/.test(x.fullName)).every((x) => !x.email && !x.cognitoUserId));
  assert.deepEqual(users.get("jefa@x.com").groups, ["admins"]);
});
test("a load that stopped halfway finishes with the same login", async () => {
  failPut = true;
  await assert.rejects(load(3, [{ fullName: "Tres Prueba", email: "tres@x.com" }]));
  failPut = false;
  const r = await load(3, [{ fullName: "Tres Prueba", email: "tres@x.com" }]);
  assert.deepEqual([r.accounts, r.warnings.length], [1, 0]);
  const x = residents().find((y) => y.email === "tres@x.com");
  assert.equal(users.get("tres@x.com").UserAttributes.find((a: any) => a.Name === "custom:residentId").Value, x.id);
});
test("invitations stop at the daily limit and continue later", async () => {
  emailQuota = 1;
  const a = await sendPendingInvitations(B);
  assert.deepEqual(a, { sent: 1, failed: 0, pending: 1, limitReached: true });
  emailQuota = 5;
  assert.deepEqual(await sendPendingInvitations(B), { sent: 1, failed: 0, pending: 0, limitReached: false });
});
