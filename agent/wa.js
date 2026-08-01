// WhatsApp multiusuario (baileys): UNA sesión por usuario, aisladas entre sí.
// Cada usuario vincula su propio teléfono; sus credenciales viven en wa-auth/<usuarioId>/
// y sus mensajes entrantes solo llegan a ese usuario. Nunca se mezclan.
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'
import QRCode from 'qrcode'
import pino from 'pino'
import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } from 'baileys'
import { transcribirBuffer, audioDisponible } from './audio.js'

const BASE_AUTH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wa-auth')
const logger = pino({ level: 'silent' })

// usuarioId -> { sock, conectado, qrPng, numero, arrancando }
const sesiones = new Map()
let onMensajeCb = null
let onEstadoCb = null

export function onMensajeWA(cb) { onMensajeCb = cb }
// Avisa cambios de conexión (para notificar al usuario por Telegram)
export function onEstadoWA(cb) { onEstadoCb = cb }

const dirDe = (usuarioId) => path.join(BASE_AUTH, String(usuarioId))
const tieneCredenciales = (usuarioId) => fs.existsSync(path.join(dirDe(usuarioId), 'creds.json'))
// Marca de "ya avisé que se vinculó": evita repetir el mensaje en cada reconexión
const marcaDe = (usuarioId) => path.join(dirDe(usuarioId), '.avisado')

export function estadoWA(usuarioId) {
  const s = sesiones.get(Number(usuarioId))
  return {
    conectado: Boolean(s?.conectado),
    esperandoQr: Boolean(s?.qrPng),
    numero: s?.numero || null,
    vinculado: tieneCredenciales(usuarioId),
  }
}

export function qrWA(usuarioId) {
  return sesiones.get(Number(usuarioId))?.qrPng || null
}

export async function iniciarWAUsuario(usuarioId) {
  usuarioId = Number(usuarioId)
  const existente = sesiones.get(usuarioId)
  if (existente?.conectado || existente?.arrancando) return estadoWA(usuarioId)

  const dir = dirDe(usuarioId)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })

  const s = { sock: null, conectado: false, qrPng: null, numero: null, arrancando: true }
  sesiones.set(usuarioId, s)

  const { state, saveCreds } = await useMultiFileAuthState(dir)
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['Orion', 'Chrome', '1.0'],
    syncFullHistory: false,
    markOnlineOnConnect: false,
    shouldSyncHistoryMessage: () => false,
    getMessage: async () => ({ conversation: '' }),
  })
  s.sock = sock
  s.arrancando = false

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u
    if (qr) {
      s.qrPng = await QRCode.toBuffer(qr, { width: 320, margin: 2 }).catch(() => null)
      s.conectado = false
      console.log(`[wa:${usuarioId}] QR listo — escanear desde la web o /wa/${usuarioId}/qr.png`)
    }
    if (connection === 'open') {
      s.conectado = true
      s.qrPng = null
      s.numero = sock.user?.id?.split(':')[0] || null
      console.log(`[wa:${usuarioId}] conectado (${s.numero})`)
      // Avisa UNA sola vez por vinculación. La marca vive en disco junto a las credenciales,
      // así sobrevive a reinicios del agente y al restart 515 que hace WhatsApp al parear.
      // (Si el usuario desvincula, se borra la carpeta entera y vuelve a avisar.)
      if (!fs.existsSync(marcaDe(usuarioId))) {
        try { fs.writeFileSync(marcaDe(usuarioId), new Date().toISOString()) } catch {}
        onEstadoCb?.({ usuarioId, estado: 'conectado', numero: s.numero })?.catch?.(() => {})
      }
    } else if (connection === 'close') {
      s.conectado = false
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        console.log(`[wa:${usuarioId}] sesión cerrada por el usuario — limpio credenciales`)
        try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
        sesiones.delete(usuarioId)
      } else {
        console.log(`[wa:${usuarioId}] desconectado (code=${code}), reintentando…`)
        setTimeout(() => iniciarWAUsuario(usuarioId).catch(e => console.error(`[wa:${usuarioId}]`, e.message)), 3000)
      }
    }
  })

  // Mensajes entrantes: SOLO se notifican para este usuarioId
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !onMensajeCb) return
    for (const m of messages) {
      try {
        const jid = m.key?.remoteJid || ''
        // WhatsApp usa @s.whatsapp.net (clásico) y @lid (nuevo, oculta el teléfono) para
        // chats 1 a 1. Excluimos grupos, estados y canales; el resto entra.
        const esGrupo = jid.endsWith('@g.us')
        const esBroadcast = jid.includes('broadcast') || jid.endsWith('@newsletter')
        if (m.key?.fromMe || esGrupo || esBroadcast || !jid) continue
        let texto = m.message?.conversation
          || m.message?.extendedTextMessage?.text
          || m.message?.imageMessage?.caption
          || m.message?.videoMessage?.caption
          || m.message?.ephemeralMessage?.message?.conversation
          || m.message?.ephemeralMessage?.message?.extendedTextMessage?.text
          || ''
        // Nota de voz: la transcribimos para poder entenderla y responderla
        const nota = m.message?.audioMessage || m.message?.ephemeralMessage?.message?.audioMessage
        if (!texto.trim() && nota && audioDisponible() && (nota.seconds || 0) <= 300) {
          try {
            const buf = await downloadMediaMessage(m, 'buffer', {})
            const dicho = await transcribirBuffer(buf, 'ogg')
            if (dicho) { texto = `[nota de voz] ${dicho}`; console.log(`[wa:${usuarioId}]   audio transcripto`) }
          } catch (e) { console.error(`[wa:${usuarioId}] no pude transcribir el audio:`, e.message) }
        }
        if (!texto.trim()) continue
        // Con @lid el número del jid no es el teléfono real; baileys lo expone aparte
        const telefono = (m.key?.senderPn || m.key?.participantPn || '').split('@')[0].replace(/\D/g, '')
        const numero = telefono || jid.split('@')[0]
        await onMensajeCb({
          usuarioId,                      // ← clave: el mensaje queda atado a su dueño
          jid,                            // se responde a este mismo jid
          numero,
          nombre: m.pushName || numero,
          texto: texto.trim(),
        })
      } catch (e) { console.error(`[wa:${usuarioId}] upsert`, e.message) }
    }
  })

  return estadoWA(usuarioId)
}

export async function enviarWA(usuarioId, destino, texto) {
  const s = sesiones.get(Number(usuarioId))
  if (!s?.conectado || !s.sock) throw new Error('este usuario no tiene WhatsApp conectado')
  let jid = destino.includes('@') ? destino : destino.replace(/[^0-9]/g, '') + '@s.whatsapp.net'
  try {
    const check = await s.sock.onWhatsApp(jid.split('@')[0])
    const hit = Array.isArray(check) ? check.find(c => c?.exists) : null
    if (hit?.jid) jid = hit.jid
  } catch {}
  try { await s.sock.assertSessions?.([jid], true) } catch {}
  const sent = await s.sock.sendMessage(jid, { text: texto })
  return sent?.key?.id || null
}

export async function desvincularWA(usuarioId) {
  const s = sesiones.get(Number(usuarioId))
  try { await s?.sock?.logout() } catch {}
  try { fs.rmSync(dirDe(usuarioId), { recursive: true, force: true }) } catch {}
  sesiones.delete(Number(usuarioId))
}

// Al arrancar el agente, reabre las sesiones de los usuarios que ya vincularon.
export async function restaurarSesiones() {
  if (!fs.existsSync(BASE_AUTH)) { fs.mkdirSync(BASE_AUTH, { recursive: true }); return [] }
  const ids = fs.readdirSync(BASE_AUTH)
    .filter(d => /^\d+$/.test(d) && tieneCredenciales(d))
    .map(Number)
  for (const id of ids) {
    iniciarWAUsuario(id).catch(e => console.error(`[wa:${id}] no pude restaurar:`, e.message))
  }
  if (ids.length) console.log(`[wa] restaurando ${ids.length} sesión(es): ${ids.join(', ')}`)
  return ids
}
