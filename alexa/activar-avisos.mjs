/**
 * Activa los avisos de paquetes en la skill de Alexa (versión en desarrollo).
 *
 *   npx ask-cli@2 configure                         (una sola vez; abre el navegador)
 *   AWS_PROFILE=... node alexa/activar-avisos.mjs
 *
 * 1. Lee la skill y la función que ya están conectadas en AWS.
 * 2. Agrega a la skill el permiso de notificaciones y los eventos que necesita.
 *    Conserva todo lo demás que tenga la skill.
 * 3. Guarda en AWS (SSM, cifradas) las credenciales con las que se mandan los
 *    avisos. No se muestran ni quedan en ningún archivo.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PREFIX = process.env.PREFIX || "urbantia-dev";
const REGION = process.env.AWS_REGION || "us-east-2";
const [project, env] = [PREFIX.slice(0, PREFIX.lastIndexOf("-")), PREFIX.slice(PREFIX.lastIndexOf("-") + 1)];
const dir = mkdtempSync(join(tmpdir(), "alexa-"));

function run(cmd, args, what) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    // Sin e.message: incluye los argumentos del comando.
    throw new Error(`${what}\n${String(e.stderr || e.stdout || "").trim().slice(0, 800)}`);
  }
}
const aws = (what, ...a) => run("aws", [...a, "--region", REGION], what);
const ask = (what, ...a) => run("npx", ["--yes", "ask-cli@2", "smapi", ...a], what);

try {
  const fn = JSON.parse(aws("No pude leer la función en AWS. Revisa AWS_PROFILE.", "lambda", "get-function-configuration", "--function-name", `${PREFIX}-alexa-skill`, "--output", "json"));
  const skill = fn.Environment?.Variables?.ALEXA_SKILL_ID;
  if (!skill) throw new Error("La función todavía no tiene el ID de la skill (alexa_skill_id en dev.tfvars).");

  const m = JSON.parse(ask("No pude leer la skill. ¿Ya corriste `npx ask-cli@2 configure` con la cuenta donde la creaste?", "get-skill-manifest", "-s", skill, "-g", "development"));
  const add = (list, item, k) => [...(list || []).filter((x) => x[k] !== item[k]), item];
  m.manifest.permissions = add(m.manifest.permissions, { name: "alexa::devices:all:notifications:write" }, "name");
  const ev = (m.manifest.events ??= {});
  ev.endpoint = { uri: fn.FunctionArn };
  ev.publications = add(ev.publications, { eventName: "AMAZON.MessageAlert.Activated" }, "eventName");
  for (const eventName of ["SKILL_PROACTIVE_SUBSCRIPTION_CHANGED", "SKILL_ACCOUNT_LINKED", "SKILL_DISABLED"]) ev.subscriptions = add(ev.subscriptions, { eventName }, "eventName");
  const file = join(dir, "skill.json");
  writeFileSync(file, JSON.stringify(m));
  ask("Amazon no aceptó los cambios de la skill.", "update-skill-manifest", "-s", skill, "-g", "development", "--manifest", `file:${file}`);

  // The update is processed after the call returns: ask until it ends.
  let status = "IN_PROGRESS", detail;
  for (let i = 0; i < 20 && status === "IN_PROGRESS"; i++) {
    execFileSync("sleep", ["3"]);
    detail = JSON.parse(ask("No pude consultar el avance.", "get-skill-status", "-s", skill, "--resource", "manifest"));
    status = detail.manifest?.lastUpdateRequest?.status ?? "SUCCEEDED";
  }
  if (status !== "SUCCEEDED") throw new Error(`Amazon no aplicó los cambios (${status}).\n${JSON.stringify(detail.manifest?.lastUpdateRequest?.errors ?? "", null, 1)}`);
  console.log("✓ La skill ya puede pedir permiso para mandar avisos");

  const c = JSON.parse(ask("No pude obtener las credenciales de avisos.", "get-skill-credentials", "-s", skill)).skillMessagingCredentials;
  if (!c?.clientId || !c?.clientSecret) throw new Error("Amazon no entregó las credenciales de avisos.");
  // By file, so the secret never appears in the list of running processes.
  const secret = join(dir, "ssm.json");
  writeFileSync(secret, JSON.stringify({ Name: `/${project}/${env}/alexa-events`, Type: "SecureString", Overwrite: true, Value: JSON.stringify({ clientId: c.clientId, clientSecret: c.clientSecret }) }), { mode: 0o600 });
  aws("No pude guardar las credenciales en AWS.", "ssm", "put-parameter", "--cli-input-json", `file://${secret}`);
  console.log("✓ Credenciales guardadas en AWS, cifradas");
  console.log("\nFalta de tu lado:\n 1. App de Alexa → Más → Skills y juegos → Tus skills → Desarrollo → Mi condominio → Configuración: activa las notificaciones.\n 2. Di una vez: «Alexa, abre mi condominio».");
} catch (e) {
  console.error(`✕ ${e.message}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
