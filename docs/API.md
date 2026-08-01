# 🌌 Orion — Asistente personal de acción

> No solo te dice qué hacer. **Lo hace por vos.**

Orion es un compañero de vida: en el onboarding entiende **quién sos hoy y quién querés ser**, y a partir de esa brecha te acompaña con acciones reales — responde tus WhatsApps y mails, registra tus gastos, trackea tus hábitos (entrenamiento, medicación, adicciones) con seguimiento proactivo, y te recuerda parciales, pagos y turnos.

## Visión (pitch)
1. Leer y responder correos (Gmail de cada usuario) ✅ (demo)
2. Responder WhatsApp ✅ (demo)
3. Registrar y controlar gastos ✅ (demo)
4. Trackear hábitos / entrenamiento / adicciones / medicación con avisos y coaching proactivo ✅ (demo — función estrella)
5. Recordatorios inteligentes (parciales, vencimientos) ✅ (demo)
6. Realizar pagos (EPE, luz, Mercado Pago, tarjetas) 🔜 roadmap
7. Sacar turnos 🔜 roadmap

Diferencial vs. Siri/Alexa: ellos informan; Orion **ejecuta** — con confirmación del usuario para todo lo que sale al mundo (mails/WA).

## Arquitectura

```
Telegram ─────────────┐
Web (chat) ─ HTTP API ┼─→ agent/index.js ─→ claude CLI (persona brain/ORION.md + contexto)
WhatsApp (baileys) ───┘        │
                               ├─→ Postgres `orion`  (usuarios, perfil, hábitos, checkins, eventos, gastos, recordatorios)
                               ├─→ nodemailer (mails, con confirmación)
                               └─→ node-cron (check-ins, consejos, avisos)
```

- Server: `<servidor>` (<IP-DEL-SERVER> / Tailscale <TAILSCALE>), código en `~/orion/`.
- **Sin datos personales hardcodeados**: todo el contexto sale del onboarding de cada usuario en la DB.

## División de trabajo
- **Este directorio (bot + integraciones)**: agente, Telegram, WhatsApp, mail, crons, API HTTP. ← este Claude
- **Web (onboarding + registro + chat)**: la hace otro Claude. Se integra SOLO por la DB Postgres y/o la API HTTP de abajo. **Este README es el contrato.**

## Base de datos compartida (Postgres)

```
DATABASE_URL = postgres://orion:<pass>@127.0.0.1:5432/orion   (ver agent/.env)
```
Esquema completo en `db/schema.sql` (la web puede leer/escribir directo):
- `usuarios(id, email, password_hash, nombre, telegram_chat_id, wa_numero, creado)` — la web crea el usuario en el registro (bcrypt en `password_hash`; el bot no lo toca).
- `perfil(usuario_id, pregunta, respuesta)` — respuestas del onboarding, texto libre. Upsert por `(usuario_id, pregunta)`.
- `habitos(usuario_id, tipo, nombre, hora_checkin, umbral_racha)` — tipo ∈ entrenamiento|medicacion|adiccion|custom. Si el onboarding detecta hábitos (ej: "tomo medicación a las 22"), la web puede crearlos acá (o vía API).
- `checkins(habito_id, fecha, respuesta, nota)` — los escribe el bot; la web los lee para dashboard.
- `eventos(usuario_id, tipo, titulo, fecha_hora, avisado)` — tipo ∈ parcial|pago|turno|otro.
- `gastos(usuario_id, fecha, tipo, monto, concepto, categoria)` — tipo ∈ gasto|ingreso|ahorro. Monto en pesos enteros.
- `recordatorios(usuario_id, ts, texto, disparado)`

Seed de demo: `db/seed.sql` (usuario `demo@orion.app` con racha de 3 días sin entrenar → dispara el coaching en vivo).

## API HTTP del agente (puerto 18800)

Para la web (CORS abierto). Base: `http://<IP-DEL-SERVER>:18800` (o Tailscale `<TAILSCALE>:18800`).

| Método | Ruta | Body | Devuelve |
|---|---|---|---|
| POST | `/chat` | `{usuario_id, mensaje}` | `{respuesta}` — mismo cerebro que Telegram |
| POST | `/usuarios` | `{email, nombre, password_hash?, wa_numero?}` | usuario (upsert por email) |
| GET | `/perfil/:usuario_id` | — | `[{pregunta, respuesta}]` |
| POST | `/perfil/:usuario_id` | `{respuestas: [{pregunta, respuesta}]}` | `{ok}` |
| GET | `/habitos/:usuario_id` | — | hábitos + `checkins` últimos 7d + `dias_sin_cumplir` |
| POST | `/habitos/:usuario_id` | `{nombre, tipo?, hora?, umbral?}` | hábito |
| GET | `/eventos/:usuario_id` | — | eventos próximos 30d |
| POST | `/eventos/:usuario_id` | `{titulo, tipo?, fecha_hora}` | evento |
| GET | `/gastos/:usuario_id` | — | `{resumen, movimientos}` del mes |
| POST | `/onboarding/:usuario_id/analizar` | `{vida, mejorar}` | IA propone `{resumen, perfil[], habitos[]}` — **no guarda** |
| POST | `/onboarding/:usuario_id/confirmar` | `{perfil[], habitos[]}` | guarda lo que el usuario revisó/editó |
| POST | `/checkin/:usuario_id` | `{habito_id, respuesta:bool, nota?}` | registra check-in (= botones ✅/❌ de Telegram); si es `false` dispara el coaching |
| GET | `/briefing/:usuario_id` | — | `{texto}` — el mismo resumen del `/briefing` |
| GET | `/pendientes/:usuario_id` | — | borradores de mail/WA esperando aprobación |
| POST | `/pendientes/:usuario_id/:pendiente_id` | `{aprobar:bool}` | envía o descarta el borrador |
| GET/POST | `/recordatorios/:usuario_id` | `{ts, texto}` | listar / crear recordatorios |
| POST | `/gastos/:usuario_id` | `{monto, concepto, categoria?, tipo?}` | carga directa sin pasar por el chat |
| GET | `/wa/:usuario_id/mensajes` | — | historial de WhatsApp (bandeja para la web) |
| POST | `/wa/:usuario_id/enviar` | `{numero, texto}` | manda un WhatsApp directo |
| GET | `/mensajes/:usuario_id` | `?limite=50` | **historial único de conversación** (Telegram + web + audio) |
| GET | `/telegram-link/:usuario_id` | — | `{url, vinculado}` — URL de un click para vincular Telegram |
| GET | `/gmail-estado/:usuario_id` | — | `{configurado, conectado, email}` — para mostrar el botón "Conectar Gmail" |
| GET | `/auth/google?usuario_id=N` | — | **redirect** al consentimiento de Google (la web manda al usuario acá) |
| GET | `/auth/google/callback` | — | Google vuelve acá; guarda tokens y redirige a `WEB_URL/gmail?ok=1` |
| GET | `/gmail/:usuario_id` | `?max=8` | `{conectado, mails:[{id, de, asunto, resumen, noLeido, threadId}]}` |
| GET | `/gmail/:usuario_id/:mailId` | — | mail completo con `cuerpo` |
| POST | `/gmail/:usuario_id` | `{para, asunto, cuerpo}` | envía desde la casilla del usuario |
| DELETE | `/gmail/:usuario_id` | — | desconecta la cuenta |
| POST | `/wa/:usuario_id/conectar` | — | arranca la sesión de WhatsApp de ese usuario |
| GET | `/wa/:usuario_id/qr.png` | — | QR **de ese usuario** (204 si ya está conectado) |
| GET | `/wa/:usuario_id/estado` | — | `{conectado, esperandoQr, numero, vinculado}` |
| DELETE | `/wa/:usuario_id` | — | desvincula su WhatsApp |
| GET | `/health` | — | `{ok}` |

Flujo web sugerido: registro → `POST /usuarios` → onboarding → `POST /perfil/:id` (+ `POST /habitos/:id` por cada hábito detectado) → chat con `POST /chat`.

### Vincular Telegram (un click, sin escribir el email)
La web **no** debe pedirle el email al usuario. Pedí `GET /telegram-link/:usuario_id` y usá la `url` que devuelve como href del botón "Vincular Telegram":

```js
const { url, vinculado } = await fetch(`${API}/telegram-link/${usuarioId}`).then(r => r.json())
// url = https://t.me/ignisOrion_bot?start=<token de un solo uso>
```

Al tocarlo, Telegram abre el bot y manda `/start <token>` solo. El bot resuelve **exactamente** ese usuario, vincula el `telegram_chat_id` y quema el token. El saludo ya sale personalizado con el "norte" y los hábitos del onboarding. Para saber si ya está vinculado, mirá `vinculado` (o `usuarios.telegram_chat_id`).

## 🔑 El chat es UNO SOLO (web ⇆ Telegram)

Telegram y la web son **dos ventanas a la misma conversación**, no dos chats distintos. Todo mensaje (escrito o dictado, por cualquier canal) se guarda en la tabla `mensajes`.

**La web NO debe mantener el historial en estado local.** Tiene que renderizar `GET /mensajes/:usuario_id`:

```js
// al abrir el chat y después de cada envío (o cada ~10s con polling)
const historial = await fetch(`${API}/mensajes/${usuarioId}?limite=50`).then(r => r.json())
// → [{id, rol: 'usuario'|'orion', texto, canal, ts}]  (orden cronológico)
```

Así, si el usuario escribe algo por Telegram, al volver a la web lo ve ahí — y al revés. El campo `canal` permite mostrar de dónde vino ("Telegram", "web", "Telegram (audio)").

## 📵 WhatsApp: NO se reenvía a Telegram

Los mensajes entrantes de WhatsApp se guardan **en silencio**. No se le reenvían al usuario: ya los tiene en su celular y sería spam. Orion los usa **solo cuando se los piden**:
- *"¿me escribió alguien?"* → Orion consulta y resume
- *"respondele a Juan que llego tarde"* → arma el borrador y pide confirmación

Para la web hay `GET /wa/:usuario_id/mensajes` si se quiere mostrar una bandeja, pero **no notifiques automáticamente**.

## 🔑 Regla de producto: la web tiene que poder hacer TODO

Telegram es un canal cómodo, pero **no puede ser obligatorio**: mucha gente (sobre todo la más grande) no maneja comandos de bot. Por eso **cada capacidad del bot tiene su endpoint HTTP** y la web debería exponerla como botón:

| En Telegram | Desde la web |
|---|---|
| Botones ✅/❌ del check-in | `POST /checkin/:id` |
| `/briefing` | `GET /briefing/:id` |
| Confirmar mail/WhatsApp con botón | `GET /pendientes/:id` + `POST /pendientes/:id/:pid` |
| `/whatsapp` (QR) | `GET /wa/:id/qr.png` + `GET /wa/:id/estado` |
| `/conectargmail` | `GET /gmail-estado/:id` + link a `/auth/google?usuario_id=:id` |
| `/mails` | `GET /gmail/:id` |
| `/gasto 5000 nafta` | `POST /gastos/:id` |
| `/eventos`, `/finanzas`, `/habitos` | `GET /eventos|gastos|habitos/:id` |
| Conversar | `POST /chat` |

**Los borradores viven en la tabla `pendientes`**, no en memoria: un usuario que nunca abrió Telegram puede aprobar sus mails y WhatsApps desde la web, y los borradores sobreviven a un reinicio del agente. La web debería mostrar un badge tipo "Orion quiere enviar 2 cosas, revisalas".

Vinculación de Telegram: es **opcional**. Si el usuario no lo vincula, todo sigue funcionando por web (lo único que pierde son los avisos proactivos push).

## Gmail multiusuario (OAuth)

Cada persona conecta **su propia casilla**: Orion lee la bandeja y manda respuestas desde su cuenta. No se usa una casilla compartida.

**Setup en Google Cloud** (una vez, lo hace el dueño del proyecto):
1. Google Cloud Console → nuevo proyecto → **APIs y servicios** → habilitar **Gmail API**.
2. **Pantalla de consentimiento OAuth**: tipo *External*. Completar nombre de la app y mails de contacto.
3. **Credenciales** → *Crear credenciales* → **ID de cliente de OAuth** → tipo *Aplicación web*.
   - URI de redireccionamiento autorizado: `https://api.orion.innovacore.ar/auth/google/callback`
4. Scopes: `gmail.readonly`, `gmail.send`, `userinfo.email`.
5. **Usuarios de prueba**: agregar los mails que van a usar la demo.
6. Copiar Client ID y Secret a `agent/.env` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) y reiniciar.

> ⚠️ **Límite real**: los scopes de Gmail son *restricted*. Sin la verificación de Google (auditoría de seguridad, semanas de trámite) la app funciona solo con los **usuarios de prueba cargados a mano (hasta 100)**. Alcanza de sobra para la demo y para early adopters, pero no es "abierto al público" todavía.

**Flujo para la web**: `GET /gmail-estado/:id` → si `conectado:false`, mostrar botón que lleve a `GET /auth/google?usuario_id=<id>` → Google pide permiso → vuelve a `WEB_URL/gmail?ok=1&email=...`. Desde ahí ya se puede listar con `GET /gmail/:id`.

En Telegram: `/mails` lista la bandeja y `/conectargmail` da el link de conexión.

## Onboarding conversacional (NO es un cuestionario)

**Nada de "¿tomás medicación? sí/no".** Son **dos campos de texto libre** (que además se pueden dictar por voz) y la IA arma el perfil sola. Es mucho más natural, y clave para gente grande o poco técnica.

**Paso 1 — "Contame de vos"** (textarea grande + botón 🎙️)
> *Placeholder de ejemplo:* "Tengo 34 años, soy contador y trabajo en un estudio en Rosario. Estudio una maestría los sábados. Entreno en el gimnasio tres veces por semana pero últimamente lo dejo bastante. Tomo enalapril todas las mañanas para la presión. Fumo unos diez por día y me gustaría dejar. Vivo con mi pareja y tenemos un perro."

**Paso 2 — "¿Qué te gustaría mejorar?"** (textarea + 🎙️)
> *Placeholder de ejemplo:* "Me gustaría un seguimiento de los entrenamientos porque solo no me organizo. Que me recuerde la medicación y me ayude a bajar el cigarrillo de a poco. Y ordenar los gastos, que no sé en qué se me va la plata."

**Paso 3 — Orion arma el perfil**
```js
const propuesta = await fetch(`${API}/onboarding/${usuarioId}/analizar`, {
  method: 'POST', headers: {'Content-Type':'application/json'},
  body: JSON.stringify({ vida, mejorar })
}).then(r => r.json())
// → { resumen, perfil:[{pregunta,respuesta}], habitos:[{nombre,tipo,hora_checkin,umbral_racha,motivo}] }
```
Tarda ~20-40 s (razona con el modelo): mostrar un loader lindo ("Orion está armando tu perfil…").

**Paso 4 — Mostrarlo para revisar y editar.** El `resumen` va arriba en grande. Cada ítem de `perfil` editable, cada `habito` con su `motivo` explicado y un check para aceptarlo o descartarlo (y poder cambiarle la hora del check-in).

**Paso 5 — Guardar solo lo que el usuario aprobó**
```js
await fetch(`${API}/onboarding/${usuarioId}/confirmar`, {
  method: 'POST', headers: {'Content-Type':'application/json'},
  body: JSON.stringify({ perfil, habitos })   // ya editados por el usuario
})
```

> **Voz**: usar la **Web Speech API del navegador** (`webkitSpeechRecognition`, `lang: 'es-AR'`) — es gratis, corre en el cliente y no necesita infra. La web transcribe y manda **texto** a `/analizar`. No hace falta subir audio al server.

**Probado end-to-end**: con el relato de ejemplo, Orion dedujo `08:00` para el enalapril a partir de "todas las mañanas", clasificó el cigarrillo como `adiccion` y propuso el hábito de entrenamiento — sin que el usuario respondiera una sola pregunta cerrada.

El perfil resultante queda en la tabla `perfil` (pregunta/respuesta), así que todo lo demás (chat, coaching, briefing) lo usa sin cambios.

## Cómo corre el bot

Ya está instalado y con la DB creada. Para reiniciarlo:

```bash
bash ~/orion/restart.sh      # con WhatsApp
bash ~/orion/restart.sh 0    # sin WhatsApp
tail -f /tmp/orion.log                    # logs
```

Instalación desde cero (referencia):
```bash
cd ~/orion/agent && cp .env.example .env && npm install && node index.js
# DB: sudo -u postgres psql -c "CREATE ROLE orion LOGIN PASSWORD '...'; " && sudo -u postgres createdb -O orion orion
#     psql "$DATABASE_URL" -f ../db/schema.sql -f ../db/seed.sql
```
Servicio: `orion-agent.service` (para la demo se corre manual con `restart.sh`).

**Vincular WhatsApp (por usuario)**: `GET /wa/:usuario_id/qr.png` → escanear desde WhatsApp → Dispositivos vinculados. El QR rota cada ~30 s (refrescar la imagen). En Telegram: `/whatsapp`.

> ⚠️ **Aislamiento entre usuarios**: hay **una sesión de baileys por usuario**, con credenciales separadas en `agent/wa-auth/<usuario_id>/`. Cada mensaje entrante llega con su `usuarioId` y se notifica **solo a su dueño** — los mensajes nunca se cruzan entre cuentas. Al reiniciar el agente, `restaurarSesiones()` reabre las sesiones ya vinculadas. Si algún día se agregan más canales, mantener esta regla: **todo evento externo tiene que venir atado a un usuario_id, nunca resolverse por "el primer usuario"**.

### Notas de implementación
- La persona vive en `brain/ORION.md`, **copiada como `brain/CLAUDE.md`** porque el CLI de `claude` auto-carga `CLAUDE.md`. Si editás una, copiá a la otra.
- `agent/.env` puede llevar `ANTHROPIC_API_KEY`: si está, el CLI usa la API; si no, usa la suscripción del CLI (que hoy tiene el token OAuth vencido en este server).
- Fechas: usar siempre el helper `fmtFecha()` (fuerza 24 h; `toLocaleString('es-AR')` sin opciones rinde 12 h sin AM/PM).

## Flujos clave del bot
- **Check-in de hábito**: a la `hora_checkin` Orion pregunta por Telegram con botones ✅/❌. Un ❌ con racha ≥ umbral dispara un mensaje de coaching generado con el perfil del usuario.
- **WhatsApp entrante**: Orion redacta una respuesta con contexto y la propone por Telegram con [Enviar / Ignorar]. Nada sale sin confirmación.
- **Mail**: "mandale un mail a X avisando que llego tarde" → borrador → botón [Enviar mail] → sale por Gmail.
- **Gastos**: "gasté 5000 en nafta" o `/gasto 5000 nafta` → tabla `gastos` → `/finanzas` o `GET /gastos/:id`.
- **Eventos**: aviso automático 24 h antes (parcial → ofrece plan de repaso; pago → "pagarlo por vos llega pronto").

## Guion de demo (5')
1. Web: registro + onboarding (5-10 preguntas) → se crea el perfil.
2. Telegram: `/start email` → Orion saluda conociendo el perfil.
3. Check-in en vivo: llega "💪 ¿Entrenaste hoy?" → tocar ❌ → **Orion aconseja usando tus propios objetivos** (racha de 3 días del seed).
4. "gasté 8000 en nafta" → cargado → `/finanzas`.
5. Otro celular manda un WhatsApp → Orion propone la respuesta → [Enviar] → llega.
6. "mandale un mail a ... que llego 15 min tarde" → borrador → [Enviar mail] → mostrar la casilla.
7. Cierre: recordatorio de pago de luz + roadmap (pagos automáticos, turnos).

**Respaldo**: grabar video de los pasos 3-6 por si falla la red del evento.
