// Gmail por usuario (OAuth 2.0). Cada persona conecta SU cuenta desde la web:
//   web → GET /auth/google?usuario_id=N → consentimiento de Google → /auth/google/callback
// Los tokens quedan en la tabla google_cuentas y se refrescan solos.
import crypto from 'crypto'
import { google } from 'googleapis'
import * as db from './db.js'

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/userinfo.email',
]

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET
const REDIRECT = process.env.GOOGLE_REDIRECT_URI || 'https://api.orion.innovacore.ar/auth/google/callback'
const STATE_SECRET = process.env.OAUTH_STATE_SECRET || 'orion-dev-state'

export const gmailConfigurado = () => Boolean(CLIENT_ID && CLIENT_SECRET)

function nuevoCliente() {
  return new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT)
}

// El state lleva el usuario_id firmado para que nadie pueda vincular una cuenta ajena.
function firmarState(usuarioId) {
  const payload = `${usuarioId}.${Date.now()}`
  const firma = crypto.createHmac('sha256', STATE_SECRET).update(payload).digest('hex').slice(0, 32)
  return `${payload}.${firma}`
}

function verificarState(state) {
  const partes = String(state || '').split('.')
  if (partes.length !== 3) return null
  const [id, ts, firma] = partes
  const esperada = crypto.createHmac('sha256', STATE_SECRET).update(`${id}.${ts}`).digest('hex').slice(0, 32)
  const ok = firma.length === esperada.length &&
    crypto.timingSafeEqual(Buffer.from(firma), Buffer.from(esperada))
  if (!ok) return null
  if (Date.now() - Number(ts) > 30 * 60000) return null // el link vale 30 minutos
  return Number(id)
}

export function urlDeConexion(usuarioId) {
  if (!gmailConfigurado()) throw new Error('Gmail no configurado (falta GOOGLE_CLIENT_ID/SECRET en .env)')
  return nuevoCliente().generateAuthUrl({
    access_type: 'offline',        // necesario para obtener refresh_token
    prompt: 'consent',
    scope: SCOPES,
    state: firmarState(usuarioId),
  })
}

export async function manejarCallback(code, state) {
  const usuarioId = verificarState(state)
  if (!usuarioId) throw new Error('state inválido o vencido')
  const cliente = nuevoCliente()
  const { tokens } = await cliente.getToken(code)
  cliente.setCredentials(tokens)
  let email = null
  try {
    const info = await google.oauth2({ version: 'v2', auth: cliente }).userinfo.get()
    email = info.data.email
  } catch {}
  await db.guardarGoogle(usuarioId, {
    email,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expiry: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
    scopes: (tokens.scope || SCOPES.join(' ')),
  })
  return { usuarioId, email }
}

// Cliente autenticado del usuario, refrescando y persistiendo el token si venció.
async function clienteDe(usuarioId) {
  const cta = await db.googleDe(usuarioId)
  if (!cta) throw new Error('este usuario todavía no conectó su Gmail')
  const cliente = nuevoCliente()
  cliente.setCredentials({
    access_token: cta.access_token,
    refresh_token: cta.refresh_token,
    expiry_date: cta.expiry ? new Date(cta.expiry).getTime() : undefined,
  })
  cliente.on('tokens', (t) => {
    db.guardarGoogle(usuarioId, {
      email: cta.email,
      access_token: t.access_token || cta.access_token,
      refresh_token: t.refresh_token || cta.refresh_token,
      expiry: t.expiry_date ? new Date(t.expiry_date) : cta.expiry,
      scopes: cta.scopes,
    }).catch(e => console.error('[gmail] no pude guardar token', e.message))
  })
  return cliente
}

export async function gmailConectado(usuarioId) {
  return Boolean(await db.googleDe(usuarioId))
}

const header = (headers, nombre) =>
  (headers || []).find(h => h.name.toLowerCase() === nombre.toLowerCase())?.value || ''

// Últimos mails de la bandeja (solo metadatos + snippet: liviano y suficiente para resumir)
export async function listarMails(usuarioId, max = 8, query = 'in:inbox') {
  const gmail = google.gmail({ version: 'v1', auth: await clienteDe(usuarioId) })
  const lista = await gmail.users.messages.list({ userId: 'me', maxResults: max, q: query })
  const ids = lista.data.messages || []
  const out = []
  for (const { id } of ids) {
    const m = await gmail.users.messages.get({
      userId: 'me', id, format: 'metadata',
      metadataHeaders: ['From', 'Subject', 'Date', 'Message-ID'],
    })
    const h = m.data.payload?.headers
    out.push({
      id: m.data.id,
      threadId: m.data.threadId,
      de: header(h, 'From'),
      asunto: header(h, 'Subject') || '(sin asunto)',
      fecha: header(h, 'Date'),
      messageId: header(h, 'Message-ID'),
      resumen: m.data.snippet || '',
      noLeido: (m.data.labelIds || []).includes('UNREAD'),
    })
  }
  return out
}

function extraerTexto(payload) {
  if (!payload) return ''
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return Buffer.from(payload.body.data, 'base64').toString('utf8')
  }
  for (const parte of payload.parts || []) {
    const t = extraerTexto(parte)
    if (t) return t
  }
  if (payload.body?.data) return Buffer.from(payload.body.data, 'base64').toString('utf8')
  return ''
}

export async function leerMail(usuarioId, id) {
  const gmail = google.gmail({ version: 'v1', auth: await clienteDe(usuarioId) })
  const m = await gmail.users.messages.get({ userId: 'me', id, format: 'full' })
  const h = m.data.payload?.headers
  return {
    id: m.data.id,
    threadId: m.data.threadId,
    de: header(h, 'From'),
    para: header(h, 'To'),
    asunto: header(h, 'Subject') || '(sin asunto)',
    fecha: header(h, 'Date'),
    messageId: header(h, 'Message-ID'),
    cuerpo: extraerTexto(m.data.payload).slice(0, 6000),
  }
}

const b64url = (s) => Buffer.from(s, 'utf8').toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

// Envía desde la cuenta del propio usuario. Si va inReplyTo/threadId, queda como respuesta en el hilo.
export async function enviarGmail(usuarioId, { para, asunto, cuerpo, threadId = null, inReplyTo = null }) {
  const gmail = google.gmail({ version: 'v1', auth: await clienteDe(usuarioId) })
  const lineas = [
    `To: ${para}`,
    `Subject: ${asunto}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
  ]
  if (inReplyTo) {
    lineas.push(`In-Reply-To: ${inReplyTo}`)
    lineas.push(`References: ${inReplyTo}`)
  }
  lineas.push('', cuerpo)
  const res = await gmail.users.messages.send({
    userId: 'me',
    requestBody: { raw: b64url(lineas.join('\r\n')), ...(threadId ? { threadId } : {}) },
  })
  return res.data.id
}

// Texto compacto de la bandeja para inyectar en el prompt
export async function contextoMails(usuarioId, max = 5) {
  try {
    const mails = await listarMails(usuarioId, max)
    if (!mails.length) return 'Bandeja vacía.'
    return mails.map((m, i) =>
      `${i + 1}. [id:${m.id}]${m.noLeido ? ' (no leído)' : ''} De: ${m.de} | Asunto: ${m.asunto}\n   ${m.resumen.slice(0, 180)}`
    ).join('\n')
  } catch (e) {
    return `(no pude leer la bandeja: ${e.message})`
  }
}
