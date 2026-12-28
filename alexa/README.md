# UrbantIA en Alexa (prototipo)

Skill personalizada en español de México, para residentes. Entiende tres cosas:

| Frase | Respuesta |
|---|---|
| "Alexa, pregúntale a mi condominio si tengo paquetes" | Cuántos hay en caseta, de qué paquetería y cuándo llegaron |
| "Alexa, pregúntale a mi condominio cuánto debo" | Saldo y vencimiento |
| "Alexa, pídele a mi condominio que me aparte el asador el sábado a las tres" | Propone el turno y reserva solo si dices que sí |

El código de retiro nunca se dice en voz alta: una bocina la escucha toda la casa.

## Cómo está hecho

- `skill-package/interactionModels/custom/es-MX.json`: las frases.
- `functions/alexa-skill/`: la función que contesta. Alexa la invoca directo; no hay una URL pública.
  - `skill.ts` lleva la conversación, `speech.ts` arma y entiende las frases, `identity.ts` valida quién habla.
  - Usa las herramientas del asistente (`assistant-resolver/tools.ts`), que llaman a los resolvers con la identidad del residente. Aplican los mismos permisos, módulos contratados y reglas de reserva que en la app.
- `infra/`: la página de inicio de sesión y el cliente de Cognito para vincular la cuenta.

Pruebas: `cd functions && npm run test:alexa`

## Conectarlo a tu Echo

Necesitas una cuenta gratuita en <https://developer.amazon.com/alexa/console/ask>, **con el mismo correo de Amazon que usa tu Echo**.

1. **Crea la skill.** Create Skill → nombre "Mi condominio" → idioma **Spanish (MX)** → modelo **Custom** → hosting **Provision your own**.
2. **Copia el Skill ID** (`amzn1.ask.skill...`), en la sección Endpoint.
3. **Vincula la cuenta.** En Account Linking, copia las tres *Alexa Redirect URLs*.
4. **Autoriza la skill.** Agrega a `infra/environments/dev.tfvars` y aplica Terraform:

   ```hcl
   alexa_skill_id      = "amzn1.ask.skill..."
   alexa_redirect_urls = ["https://...", "https://...", "https://..."]
   ```

5. **Endpoint.** Elige AWS Lambda ARN y pega `terraform output alexa_function_arn` en Default Region.
6. **Account Linking**, tipo Authorization Code Grant:

   | Campo | Valor |
   |---|---|
   | Web Authorization URI | `<login_url>/oauth2/authorize` |
   | Access Token URI | `<login_url>/oauth2/token` |
   | Client ID | `terraform output alexa_client_id` |
   | Client Secret | Consola de Cognito → App clients → `...-alexa` |
   | Authentication Scheme | HTTP Basic |
   | Scope | `openid` |

   `<login_url>` sale de `terraform output login_url`.
7. **Frases.** Interaction Model → JSON Editor → pega `es-MX.json` → Save → Build.
8. **Prueba.** En la pestaña Test elige Development. En la app de Alexa, busca la skill en *Tus skills → Desarrollo*, actívala e inicia sesión con una cuenta de residente.

## Avisos de paquetes

Cuando la caseta registra un paquete, Alexa suena y muestra la luz amarilla. A
"¿qué notificaciones tengo?" responde que hay un mensaje nuevo de la caseta; los
detalles se piden con "abre mi condominio". Amazon solo permite textos fijos, y
el código de retiro no se manda porque cualquiera en casa podría oírlo.

1. Inicia sesión en Amazon, una sola vez: `npx ask-cli@2 configure`. Cuando
   pregunte si quieres vincular una cuenta de AWS, responde que no.
2. `AWS_PROFILE=... node alexa/activar-avisos.mjs`. Agrega el permiso y los
   eventos a la skill, y guarda sus credenciales cifradas en AWS (SSM) sin
   mostrarlas.
3. En la app de Alexa: *Más → Skills y juegos → Tus skills → Desarrollo → Mi
   condominio → Configuración*, activa las notificaciones.
4. Di "Alexa, abre mi condominio" una vez, para relacionar el Echo con tu cuenta.
5. Registra un paquete para tu departamento desde la caseta.

Al publicar la skill, cambia `ALEXA_EVENTS_STAGE` a `production` en
`infra/modules/notifications/main.tf`.

## Antes de publicarla

- La página de inicio de sesión es la genérica de Cognito, en inglés: falta ponerle la marca y el español.
- Amazon pide aviso de privacidad y términos de uso en una URL pública.
- "Mi condominio" es un nombre genérico. Para usar "UrbantIA", Amazon pide demostrar que la marca es tuya (un nombre de una sola palabra solo se acepta así).
