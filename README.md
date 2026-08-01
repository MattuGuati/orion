<div align="center">

<img src="assets/logo.jpeg" alt="Orion" width="180" />

# 🌌 Orion

**No solo te dice qué hacer. Lo hace por vos.**

Asistente personal que ejecuta acciones reales: responde tus mails y WhatsApps,
registra tus gastos, sigue tus hábitos y te recuerda lo importante.

</div>

---

## El problema

Siri y Alexa te *informan*. Te dicen el clima, ponen música, arman un temporizador. Pero no pagan la factura, no contestan el WhatsApp que tenés pendiente hace tres días, y no te van a decir nada si dejaste de entrenar.

Orion actúa. Y para hacerlo, primero entiende **quién sos** y **quién querés ser**.

## Cómo funciona

En el onboarding no hay formulario: le contás tu vida con tus palabras (escribiendo o dictando) y qué querés mejorar. Con eso, una IA arma tu perfil y te propone qué hábitos seguir. Vos lo revisás, lo corregís, y listo.

A partir de ahí Orion te acompaña por **chat** — en la web o en Telegram, es la misma conversación — y actúa por vos.

## Qué hace

| | Estado |
|---|---|
| 📬 **Leer y responder mails** — conecta tu Gmail, resume tu bandeja y redacta respuestas | ✅ |
| 💬 **WhatsApp** — vinculás tu número; "¿me escribió alguien?" / "respondele a Juan que llego tarde" | ✅ |
| 💸 **Gastos** — "gasté 8000 en nafta el martes" y queda registrado con la fecha correcta | ✅ |
| 🎯 **Hábitos** — check-ins diarios (entrenamiento, medicación, adicciones) con seguimiento de rachas | ✅ |
| 🧭 **Coaching proactivo** — si dejaste de entrenar te lo dice, usando *tus* objetivos como argumento | ✅ |
| 🔔 **Recordatorios** — parciales, vencimientos, turnos | ✅ |
| 🎙️ **Audios** — le hablás y te entiende (transcripción local, el audio no sale del server) | ✅ |
| 💳 **Pagar servicios** (luz, tarjetas) | 🔜 |
| 📅 **Sacar turnos** | 🔜 |

**Todo lo que sale al mundo pasa por vos.** Los mails y WhatsApps se arman como borrador y se envían recién cuando los confirmás.

## Un ejemplo real

> **Vos:** gasté 8000 en nafta hoy
>
> **Orion:** Listo, te registro $8.000 en nafta.
> Ojo que mañana vence la luz y pasado tenés el parcial de Base de Datos.
> Y mirá, van 3 días sin entrenar. Dijiste que querías 4 veces por semana — hoy podés arrancar aunque sea 20 minutos, ¿dale?

No se lo preguntaron. Lo dijo porque conoce el contexto.

## Arquitectura

```
Telegram ─────────────┐
Web (chat) ─ HTTP API ─┼─→ agente ──→ modelo (persona + contexto del usuario)
WhatsApp ─────────────┘      │
                             ├─→ PostgreSQL   perfil · hábitos · check-ins · eventos · gastos · conversación
                             ├─→ Gmail API    OAuth por usuario (cada uno su casilla)
                             ├─→ Baileys      una sesión de WhatsApp por usuario, aisladas
                             ├─→ Whisper      transcripción de audios, local
                             └─→ cron         check-ins y avisos proactivos
```

**Decisiones que importan:**

- **Aislamiento entre usuarios.** Una sesión de WhatsApp por persona, credenciales separadas, y cada evento externo viaja atado a su `usuario_id`. Nada se cruza.
- **Sin estado compartido en el modelo.** Cada llamada es independiente; la memoria de cada usuario se inyecta desde la base. Así no hay fuga de contexto entre cuentas.
- **La web puede hacer todo lo que hace el bot.** Telegram es opcional: mucha gente no maneja comandos de bot, y el producto no puede depender de eso.
- **Los borradores viven en la base**, no en memoria: se aprueban desde la web o desde Telegram, indistintamente, y sobreviven a un reinicio.

## Stack

Node.js · PostgreSQL · [Baileys](https://github.com/WhiskeySockets/Baileys) (WhatsApp) · [faster-whisper](https://github.com/SYSTRAN/faster-whisper) (audio) · Gmail API · Telegram Bot API

Cero frameworks en el backend: HTTP nativo y SQL a mano.

## Correrlo

Requisitos: Node 20+, PostgreSQL 14+, Python 3 (para audios), `ffmpeg`.

```bash
# 1. Base de datos
createdb orion
psql orion -f db/schema.sql
psql orion -f db/seed.sql        # usuario demo, opcional

# 2. Agente
cd agent
cp .env.example .env             # completar credenciales
npm install
node index.js

# 3. Web
cd ../web
cp .env.example .env
npm install
node server.js
```

Para los audios:
```bash
python3 -m venv .venv-whisper
.venv-whisper/bin/pip install faster-whisper
```

### Credenciales que hacen falta

| Variable | Para qué | Dónde se saca |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | el bot | [@BotFather](https://t.me/BotFather) |
| `DATABASE_URL` | base de datos | tu PostgreSQL |
| `GOOGLE_CLIENT_ID` / `SECRET` | leer y enviar mails | Google Cloud → OAuth |
| `SMTP_USER` / `SMTP_PASS` | códigos de verificación | contraseña de aplicación de Gmail |
| `ANTHROPIC_API_KEY` | el razonamiento | [console.anthropic.com](https://console.anthropic.com) |

> ⚠️ Los scopes de Gmail son *restricted*: hasta pasar la verificación de Google, la app funciona solo con los usuarios de prueba que cargues en la consola.

## API

El agente expone una API HTTP para que la web (o cualquier cliente) haga todo lo que hace el bot:

```
POST /chat                          conversar
POST /onboarding/:id/analizar       texto libre → perfil propuesto
POST /onboarding/:id/confirmar      guardar el perfil revisado
GET  /mensajes/:id                  historial único (web + Telegram)
POST /checkin/:id                   registrar un hábito
GET  /pendientes/:id                borradores esperando aprobación
GET  /gmail/:id                     bandeja de entrada
GET  /wa/:id/qr.png                 vincular WhatsApp
```

Contrato completo en [`docs/API.md`](docs/API.md).

## Estado

Proyecto en desarrollo activo, nacido en un evento de shippeo en Rosario 🇦🇷

## Licencia

MIT
