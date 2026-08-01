// API HTTP para la web de Orion (onboarding + chat). Sin frameworks: http nativo.
// Contrato documentado en ../README.md — coordinar cambios con la web.
import http from 'http'
import { randomBytes } from 'crypto'
import { readFile } from 'fs/promises'
import * as db from './db.js'
import { qrWA, estadoWA, iniciarWAUsuario, desvincularWA, enviarWA } from './wa.js'
import { urlDeConexion, manejarCallback, listarMails, leerMail, gmailConfigurado, gmailConectado } from './gmail.js'

const WEB_URL = process.env.WEB_URL || 'https://orion.innovacore.ar'
const BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME || 'ignisOrion_bot'

function json(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  })
  res.end(body)
}

function leerBody(req) {
  return new Promise((resolve, reject) => {
    let buf = ''
    req.on('data', c => { buf += c; if (buf.length > 256 * 1024) { req.destroy(); reject(new Error('payload too big')) } })
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

// procesarMensaje se inyecta desde index.js para evitar import circular
export function iniciarHTTP({ procesarMensaje, puerto, enviarMailDe, resolverPendiente, briefing, revisarRacha, analizarOnboarding, confirmarOnboarding }) {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') return json(res, 204, {})
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
      const [ruta, id, sub] = url.pathname.split('/').filter(Boolean)

      // ---------- Gmail OAuth ----------
      // GET /auth/google?usuario_id=N  → manda al consentimiento de Google
      if (req.method === 'GET' && ruta === 'auth' && id === 'google' && !sub) {
        const usuarioId = Number(url.searchParams.get('usuario_id'))
        if (!usuarioId) return json(res, 400, { error: 'usuario_id requerido' })
        if (!gmailConfigurado()) return json(res, 503, { error: 'Gmail no configurado en el server' })
        const u = await db.usuarioPorId(usuarioId)
        if (!u) return json(res, 404, { error: 'usuario no existe' })
        res.writeHead(302, { Location: urlDeConexion(usuarioId) })
        return res.end()
      }

      // GET /auth/google/callback?code&state  → guarda tokens y vuelve a la web
      if (req.method === 'GET' && ruta === 'auth' && id === 'google' && sub === 'callback') {
        const error = url.searchParams.get('error')
        if (error) { res.writeHead(302, { Location: `${WEB_URL}/gmail?error=${encodeURIComponent(error)}` }); return res.end() }
        try {
          const { email } = await manejarCallback(url.searchParams.get('code'), url.searchParams.get('state'))
          res.writeHead(302, { Location: `${WEB_URL}/gmail?ok=1&email=${encodeURIComponent(email || '')}` })
          return res.end()
        } catch (e) {
          res.writeHead(302, { Location: `${WEB_URL}/gmail?error=${encodeURIComponent(e.message)}` })
          return res.end()
        }
      }

      // GET /gmail/:usuario_id           → últimos mails
      // GET /gmail/:usuario_id/:mailId   → un mail completo
      // POST /gmail/:usuario_id          → enviar {para, asunto, cuerpo}
      if (ruta === 'gmail' && id) {
        const usuarioId = Number(id)
        if (req.method === 'GET' && sub) return json(res, 200, await leerMail(usuarioId, sub))
        if (req.method === 'GET') {
          if (!(await gmailConectado(usuarioId))) return json(res, 200, { conectado: false, mails: [] })
          const max = Number(url.searchParams.get('max') || 8)
          return json(res, 200, { conectado: true, mails: await listarMails(usuarioId, max) })
        }
        if (req.method === 'POST') {
          const b = await leerBody(req)
          if (!b.para || !b.cuerpo) return json(res, 400, { error: 'para y cuerpo requeridos' })
          const r = await enviarMailDe(usuarioId, b)
          return json(res, 200, r)
        }
      }

      // ---------- Onboarding conversacional ----------
      // POST /onboarding/:usuario_id/analizar  {vida, mejorar}  → PROPONE perfil (no guarda)
      // POST /onboarding/:usuario_id/confirmar {perfil[], habitos[]} → guarda lo que el usuario aprobó
      if (req.method === 'POST' && ruta === 'onboarding' && id) {
        const usuarioId = Number(id)
        const u = await db.usuarioPorId(usuarioId)
        if (!u) return json(res, 404, { error: 'usuario no existe' })
        const b = await leerBody(req)

        if (sub === 'analizar') {
          if (!b.vida && !b.mejorar) return json(res, 400, { error: 'mandá al menos vida o mejorar' })
          try {
            return json(res, 200, await analizarOnboarding({ vida: b.vida, mejorar: b.mejorar }))
          } catch (e) {
            return json(res, 502, { error: 'no pude armar el perfil: ' + e.message })
          }
        }
        if (sub === 'confirmar') {
          return json(res, 200, await confirmarOnboarding(usuarioId, {
            perfil: b.perfil || [], habitos: b.habitos || [],
          }))
        }
      }

      // ---------- Paridad con Telegram: todo se puede hacer desde la web ----------

      // POST /checkin/:usuario_id {habito_id, respuesta:bool, nota?, fecha?}
      // Equivale a los botones ✅/❌ de Telegram. Si es negativo, dispara el coaching.
      if (req.method === 'POST' && ruta === 'checkin' && id) {
        const usuarioId = Number(id)
        const b = await leerBody(req)
        if (!b.habito_id || typeof b.respuesta !== 'boolean') {
          return json(res, 400, { error: 'habito_id y respuesta (bool) requeridos' })
        }
        const u = await db.usuarioPorId(usuarioId)
        if (!u) return json(res, 404, { error: 'usuario no existe' })
        const habitos = await db.habitosDe(usuarioId)
        const h = habitos.find(x => x.id === Number(b.habito_id))
        if (!h) return json(res, 404, { error: 'ese hábito no es de este usuario' })
        const fecha = b.fecha || new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10)
        await db.registrarCheckin(h.id, fecha, b.respuesta, b.nota || null)
        // el consejo se genera en segundo plano: no demoramos la respuesta de la web
        if (!b.respuesta) revisarRacha(u, h).catch(() => {})
        return json(res, 200, { ok: true, habito: h.nombre, respuesta: b.respuesta, fecha })
      }

      // GET /mensajes/:usuario_id → historial ÚNICO de conversación (Telegram + web + audio).
      // La web debe renderizar esto, no un estado local: así los dos lados muestran lo mismo.
      if (req.method === 'GET' && ruta === 'mensajes' && id) {
        const limite = Math.min(Number(url.searchParams.get('limite') || 50), 200)
        const msgs = await db.ultimosMensajes(Number(id), limite)
        return json(res, 200, msgs)
      }

      // GET /briefing/:usuario_id → el mismo resumen del /briefing de Telegram
      if (req.method === 'GET' && ruta === 'briefing' && id) {
        const u = await db.usuarioPorId(Number(id))
        if (!u) return json(res, 404, { error: 'usuario no existe' })
        return json(res, 200, { texto: await briefing(u) })
      }

      // Borradores esperando confirmación (mails y WhatsApp que Orion quiere mandar)
      // GET  /pendientes/:usuario_id
      // POST /pendientes/:usuario_id/:pendiente_id  {aprobar:bool}
      if (ruta === 'pendientes' && id) {
        if (req.method === 'GET') return json(res, 200, await db.pendientesDe(Number(id)))
        if (req.method === 'POST' && sub) {
          const b = await leerBody(req)
          const p = await db.pendientePorId(Number(sub))
          if (!p || p.usuario_id !== Number(id)) return json(res, 404, { error: 'ese borrador no es de este usuario' })
          try {
            return json(res, 200, await resolverPendiente(Number(sub), b.aprobar !== false))
          } catch (e) { return json(res, 409, { error: e.message }) }
        }
      }

      // GET /recordatorios/:usuario_id · POST para crear uno
      if (ruta === 'recordatorios' && id) {
        if (req.method === 'GET') return json(res, 200, await db.recordatoriosProximos(Number(id)))
        if (req.method === 'POST') {
          const b = await leerBody(req)
          if (!b.ts || !b.texto) return json(res, 400, { error: 'ts (ISO) y texto requeridos' })
          return json(res, 200, await db.crearRecordatorio(Number(id), new Date(b.ts), b.texto))
        }
      }

      // POST /gastos/:usuario_id {monto, concepto, categoria?, tipo?} — carga directa sin pasar por el chat
      if (req.method === 'POST' && ruta === 'gastos' && id) {
        const b = await leerBody(req)
        if (!b.monto || !b.concepto) return json(res, 400, { error: 'monto y concepto requeridos' })
        return json(res, 200, await db.registrarGasto(Number(id), b))
      }

      // GET /telegram-link/:usuario_id → link de un click para vincular Telegram desde la web
      if (req.method === 'GET' && ruta === 'telegram-link' && id) {
        const usuarioId = Number(id)
        const u = await db.usuarioPorId(usuarioId)
        if (!u) return json(res, 404, { error: 'usuario no existe' })
        if (!BOT_USERNAME) return json(res, 503, { error: 'bot de Telegram no configurado' })
        const token = randomBytes(16).toString('hex')
        await db.generarLinkToken(usuarioId, token)
        return json(res, 200, {
          url: `https://t.me/${BOT_USERNAME}?start=${token}`,
          vinculado: Boolean(u.telegram_chat_id),
        })
      }

      // Estado de la conexión de Gmail (para que la web muestre "Conectar Gmail" o "Conectado")
      if (req.method === 'GET' && ruta === 'gmail-estado' && id) {
        const cta = await db.googleDe(Number(id))
        return json(res, 200, { configurado: gmailConfigurado(), conectado: Boolean(cta), email: cta?.email || null })
      }
      if (req.method === 'DELETE' && ruta === 'gmail' && id) {
        await db.desconectarGoogle(Number(id))
        return json(res, 200, { ok: true })
      }

      // POST /chat {usuario_id, mensaje} → {respuesta}
      if (req.method === 'POST' && ruta === 'chat') {
        const b = await leerBody(req)
        if (!b.usuario_id || !b.mensaje) return json(res, 400, { error: 'usuario_id y mensaje requeridos' })
        const u = await db.usuarioPorId(Number(b.usuario_id))
        if (!u) return json(res, 404, { error: 'usuario no existe' })
        const respuesta = await procesarMensaje({ usuario: u, texto: String(b.mensaje), canal: 'web' })
        return json(res, 200, { respuesta })
      }

      // POST /usuarios {email, nombre, password_hash?, wa_numero?} → usuario (la web lo llama al registrarse)
      if (req.method === 'POST' && ruta === 'usuarios') {
        const b = await leerBody(req)
        if (!b.email || !b.nombre) return json(res, 400, { error: 'email y nombre requeridos' })
        const u = await db.crearUsuario(b)
        return json(res, 200, u)
      }

      // GET/POST /perfil/:usuario_id — respuestas del onboarding
      if (ruta === 'perfil' && id) {
        if (req.method === 'GET') return json(res, 200, await db.perfilDe(Number(id)))
        if (req.method === 'POST') {
          const b = await leerBody(req)
          if (!Array.isArray(b.respuestas)) return json(res, 400, { error: 'respuestas[] requerido' })
          await db.guardarPerfil(Number(id), b.respuestas)
          return json(res, 200, { ok: true })
        }
      }

      // GET /habitos/:usuario_id — hábitos con últimos check-ins | POST crea hábito
      if (ruta === 'habitos' && id) {
        if (req.method === 'GET') {
          const habitos = await db.habitosDe(Number(id))
          for (const h of habitos) {
            h.checkins = await db.checkinsRecientes(h.id, 7)
            h.dias_sin_cumplir = await db.diasSinCumplir(h.id)
          }
          return json(res, 200, habitos)
        }
        if (req.method === 'POST') {
          const b = await leerBody(req)
          if (!b.nombre) return json(res, 400, { error: 'nombre requerido' })
          return json(res, 200, await db.crearHabito(Number(id), b))
        }
      }

      // GET /eventos/:usuario_id | POST crea evento {titulo, tipo, fecha_hora}
      if (ruta === 'eventos' && id) {
        if (req.method === 'GET') return json(res, 200, await db.eventosProximos(Number(id), 30))
        if (req.method === 'POST') {
          const b = await leerBody(req)
          if (!b.titulo || !b.fecha_hora) return json(res, 400, { error: 'titulo y fecha_hora requeridos' })
          return json(res, 200, await db.crearEvento(Number(id), b))
        }
      }

      // GET /gastos/:usuario_id — movimientos del mes + resumen
      if (req.method === 'GET' && ruta === 'gastos' && id) {
        return json(res, 200, {
          resumen: await db.resumenFinanzas(Number(id)),
          movimientos: await db.gastosDelMes(Number(id)),
        })
      }

      // ---------- WhatsApp: una sesión POR USUARIO ----------
      // POST /wa/:usuario_id/conectar  → arranca la sesión y empieza a emitir QR
      // GET  /wa/:usuario_id/qr.png    → QR de ESE usuario (204 si ya está conectado)
      // GET  /wa/:usuario_id/estado    → {conectado, esperandoQr, numero, vinculado}
      // DELETE /wa/:usuario_id         → desvincula
      if (ruta === 'wa' && id && /^\d+$/.test(id)) {
        const usuarioId = Number(id)
        const u = await db.usuarioPorId(usuarioId)
        if (!u) return json(res, 404, { error: 'usuario no existe' })

        if (req.method === 'POST' && sub === 'conectar') {
          return json(res, 200, await iniciarWAUsuario(usuarioId))
        }
        if (req.method === 'GET' && sub === 'estado') return json(res, 200, estadoWA(usuarioId))
        if (req.method === 'GET' && (sub === 'qr.png' || sub === 'qr')) {
          // si todavía no arrancó la sesión, la arrancamos para que genere el QR
          if (!estadoWA(usuarioId).conectado && !qrWA(usuarioId)) {
            await iniciarWAUsuario(usuarioId).catch(() => {})
            await new Promise(r => setTimeout(r, 2500))
          }
          const png = qrWA(usuarioId)
          if (!png) { res.writeHead(204); return res.end() }
          res.writeHead(200, {
            'Content-Type': 'image/png', 'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
          })
          return res.end(png)
        }
        // GET /wa/:usuario_id/mensajes → historial (para mostrar la bandeja en la web)
        if (req.method === 'GET' && sub === 'mensajes') {
          return json(res, 200, await db.mensajesWA(usuarioId, 50))
        }
        // POST /wa/:usuario_id/enviar {numero, texto} → manda directo desde la web
        if (req.method === 'POST' && sub === 'enviar') {
          const b = await leerBody(req)
          if (!b.numero || !b.texto) return json(res, 400, { error: 'numero y texto requeridos' })
          if (!estadoWA(usuarioId).conectado) return json(res, 409, { error: 'WhatsApp no vinculado' })
          const msgId = await enviarWA(usuarioId, String(b.numero), String(b.texto))
          await db.guardarMensajeWA(usuarioId, {
            jid: String(b.numero), numero: String(b.numero).replace(/[^0-9]/g, ''),
            nombre: null, texto: String(b.texto), entrante: false,
          })
          return json(res, 200, { ok: true, id: msgId })
        }
        if (req.method === 'DELETE') {
          await desvincularWA(usuarioId)
          return json(res, 200, { ok: true })
        }
      }

      // Logo de Orion — lo usa la web y las metatags de compartido
      if (req.method === 'GET' && (ruta === 'logo.jpeg' || ruta === 'logo.jpg' || ruta === 'logo')) {
        try {
          const img = await readFile(new URL('../assets/logo.jpeg', import.meta.url))
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': img.length,
            'Cache-Control': 'public, max-age=86400',
            'Access-Control-Allow-Origin': '*',
          })
          return res.end(img)
        } catch {
          return json(res, 404, { error: 'logo no encontrado' })
        }
      }

      if (req.method === 'GET' && ruta === 'health') return json(res, 200, { ok: true, servicio: 'orion-agent' })

      return json(res, 404, { error: 'ruta desconocida' })
    } catch (e) {
      console.error('[http]', e)
      return json(res, 500, { error: e.message })
    }
  })
  server.listen(puerto, '0.0.0.0', () => console.log(`[http] API de Orion en :${puerto}`))
  return server
}
