// Orion — asistente personal de acción. Núcleo del agente:
// Telegram + API HTTP (web) + WhatsApp entran por procesarMensaje(); el contexto
// del usuario vive en Postgres y el razonamiento lo hace el CLI de claude.
import 'dotenv/config'
import TelegramBot from 'node-telegram-bot-api'
import { spawn } from 'child_process'
import crypto from 'crypto'
import cron from 'node-cron'
import path from 'path'
import { fileURLToPath } from 'url'
import * as db from './db.js'
import { iniciarHTTP } from './http.js'
import { onMensajeWA, onEstadoWA, enviarWA, estadoWA, iniciarWAUsuario, restaurarSesiones } from './wa.js'
import { enviarMail, mailDisponible } from './mail.js'
import { transcribirBuffer, audioDisponible } from './audio.js'
import { enviarGmail, listarMails, contextoMails, gmailConectado, gmailConfigurado, urlDeConexion } from './gmail.js'

const BRAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'brain')
const TZ = 'America/Argentina/Buenos_Aires'
const TOKEN = process.env.TELEGRAM_BOT_TOKEN
const HTTP_PORT = Number(process.env.HTTP_PORT || 18800)

const bot = TOKEN ? new TelegramBot(TOKEN, { polling: true }) : null
if (!bot) console.warn('[orion] sin TELEGRAM_BOT_TOKEN — corriendo solo con API HTTP')

// Los borradores viven en Postgres (tabla `pendientes`), no en memoria: así se pueden
// confirmar desde Telegram O desde la web, y sobreviven a un reinicio del agente.

const hoyISO = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10)
// Formato 24h explícito: es-AR en este Node rinde 12h sin AM/PM y confunde las horas.
const fmtFecha = (d) => new Date(d).toLocaleString('es-AR', {
  timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hour12: false,
})
const hashCodigo = (c) => crypto.createHash('sha256').update(String(c).trim()).digest('hex')
const ahora = () => fmtFecha(new Date())
// Con día de la semana, para que pueda resolver "el martes", "ayer", "el finde"
const ahoraConDia = () => {
  const d = new Date()
  const dia = d.toLocaleDateString('es-AR', { timeZone: TZ, weekday: 'long' })
  return `${dia} ${fmtFecha(d)} (hoy es ${hoyISO()})`
}

// Calendario explícito de los últimos días: el modelo hace mal la aritmética de fechas
// ("el martes" → se equivocaba de día), así que se lo damos resuelto.
function calendarioReciente(dias = 9) {
  const L = []
  for (let i = 0; i < dias; i++) {
    const d = new Date(Date.now() - 3 * 3600000 - i * 86400000)
    const iso = d.toISOString().slice(0, 10)
    const nombre = new Date(iso + 'T12:00:00-03:00')
      .toLocaleDateString('es-AR', { timeZone: TZ, weekday: 'long', day: '2-digit', month: '2-digit' })
    L.push(`- ${iso} = ${nombre}${i === 0 ? ' (HOY)' : i === 1 ? ' (ayer)' : ''}`)
  }
  return L.join('\n')
}
const plata = (n) => '$' + Number(n).toLocaleString('es-AR')

// SIN --continue a propósito: ese flag continúa UN ÚNICO hilo de conversación por
// directorio, así que todos los usuarios compartirían contexto (fuga entre cuentas) y
// arrastraría afirmaciones viejas. Cada llamada es sin estado; la memoria de cada
// usuario se inyecta desde Postgres (perfil, hábitos, finanzas e historial propio).
function callClaude(prompt) {
  return new Promise((resolve, reject) => {
    const args = ['--print', '--model', 'sonnet', '--permission-mode', 'default']
    const env = { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL: '1' }
    // Con ANTHROPIC_API_KEY en .env usamos la API; sin ella, la suscripción del CLI.
    if (!process.env.ANTHROPIC_API_KEY) delete env.ANTHROPIC_API_KEY
    const child = spawn('claude', args, { cwd: BRAIN, env, timeout: 300000 })
    let out = ''; let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('close', code => {
      if (code !== 0 && !out.trim()) return reject(new Error(`claude exit ${code}: ${err.slice(0, 300)}`))
      resolve(out.trim())
    })
    child.on('error', reject)
    child.stdin.write(prompt)
    child.stdin.end()
  })
}

// Telegram no renderiza markdown si no mandamos parse_mode, y usar parse_mode es
// riesgoso (un asterisco suelto hace fallar el mensaje entero). Sacamos los marcadores.
function limpiarMarkdown(t) {
  return String(t)
    .replace(/\*\*\*(.+?)\*\*\*/gs, '$1')
    .replace(/\*\*(.+?)\*\*/gs, '$1')
    .replace(/(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, '$1')
    .replace(/(?<![\w_])__(.+?)__(?![\w_])/gs, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^(\s*)[-*]\s+/gm, '$1• ')
    .replace(/`{1,3}/g, '')
}

// Al usuario no le interesa el mecanismo interno: sacamos las directivas y cualquier
// mención a la plomería (nombres de archivos de configuración, "la capa Node", etc.).
function sacarPlomeria(texto) {
  return String(texto)
    .replace(/@@ACCION[^\n]*/gi, '')
    .replace(/\b(ORION|CLAUDE)\.md\b/gi, 'mis instrucciones')
    .replace(/\bla capa Node\b/gi, 'el sistema')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

async function responder(chatId, texto, extra = {}) {
  if (!bot) return
  const t = limpiarMarkdown(texto || 'listo')
  for (let i = 0; i < t.length; i += 4000) {
    await bot.sendMessage(chatId, t.slice(i, i + 4000), i + 4000 >= t.length ? extra : {})
  }
}

// --- contexto vivo del usuario (desde Postgres) ---
async function contextoDe(usuario) {
  const [perfil, habitos, eventos, recordatorios] = await Promise.all([
    db.perfilDe(usuario.id), db.habitosDe(usuario.id),
    db.eventosProximos(usuario.id, 7), db.recordatoriosProximos(usuario.id),
  ])
  const L = []
  L.push(`Usuario: ${usuario.nombre} (id ${usuario.id})`)
  if (perfil.length) {
    L.push('Perfil (onboarding):')
    for (const p of perfil) L.push(`- ${p.pregunta} → ${p.respuesta}`)
  }
  if (habitos.length) {
    L.push('Hábitos y rachas:')
    for (const h of habitos) {
      const dias = await db.diasSinCumplir(h.id)
      const ult = await db.checkinsRecientes(h.id, 7)
      const resumen = ult.map(c => `${c.fecha.toISOString().slice(5, 10)}:${c.respuesta ? 'sí' : 'no'}`).join(' ')
      L.push(`- ${h.nombre} (${h.tipo}${h.hora_checkin ? ', check-in ' + String(h.hora_checkin).slice(0, 5) : ''})${h.activo === false ? ' [PAUSADO]' : ''} — ${dias >= 999 ? 'sin registros cumplidos' : dias + ' día(s) sin cumplir'}. Últimos: ${resumen || 'sin datos'}`)
    }
  }
  if (eventos.length) {
    L.push('Eventos próximos (7 días):')
    for (const e of eventos) L.push(`- [${e.tipo}] ${e.titulo} — ${fmtFecha(e.fecha_hora)}`)
  }
  if (recordatorios.length) {
    L.push('Recordatorios pendientes:')
    for (const r of recordatorios) L.push(`- ${fmtFecha(r.ts)} — ${r.texto}`)
  }
  const fin = await db.resumenFinanzas(usuario.id)
  if (fin.length) {
    L.push('Finanzas del mes:')
    for (const f of fin) L.push(`- ${f.tipo}/${f.categoria}: ${plata(f.total)} (${f.n} mov.)`)
  }
  // Con id y fecha para poder corregir o borrar un movimiento puntual
  const movs = await db.ultimosGastos(usuario.id, 12)
  if (movs.length) {
    L.push('Últimos movimientos (id | fecha | tipo | concepto | monto):')
    for (const m of movs) {
      L.push(`- ${m.id} | ${new Date(m.fecha).toISOString().slice(0, 10)} | ${m.tipo} | ${m.concepto} | ${plata(m.monto)}`)
    }
  }
  return L.join('\n')
}

// --- núcleo: un solo pipeline para Telegram, web y WhatsApp ---
export async function procesarMensaje({ usuario, texto, canal }) {
  const contexto = await contextoDe(usuario)
  // La bandeja solo se consulta si el mensaje habla de mails (evita latencia innecesaria)
  let mails = ''
  if (/\b(mail|mails|correo|correos|casilla|bandeja|inbox|respond)/i.test(texto) && await gmailConectado(usuario.id)) {
    mails = '\n--- Bandeja de Gmail (últimos) ---\n' + await contextoMails(usuario.id, 5) + '\n--- fin bandeja ---\n'
  }
  // Bandeja de WhatsApp: solo si el mensaje la menciona (mismo criterio que Gmail)
  let wa = ''
  if (/\b(whatsapp|wsp|wpp|wasap|mensaje|mensajes|chat|chats|escrib|contest)/i.test(texto)
      && estadoWA(usuario.id).conectado) {
    const msgs = await db.mensajesWA(usuario.id, 15)
    wa = msgs.length
      ? '\n--- WhatsApp (últimos mensajes) ---\n' +
        msgs.slice().reverse().map(m => {
          // Con @lid no siempre hay teléfono ni nombre: mostramos lo que haya, sin "null"
          const quien = m.entrante
            ? (m.nombre || (/^\d{8,15}$/.test(m.numero || '') ? `+${m.numero}` : 'Contacto sin nombre'))
            : 'Vos'
          return `${quien}: ${m.texto}`
        }).join('\n') +
        '\n--- fin WhatsApp ---\n'
      : '\n(WhatsApp conectado, pero todavía no llegó ningún mensaje nuevo)\n'
  }
  // Historial propio de este usuario (reemplaza a --continue, que era compartido)
  const previos = await db.ultimosMensajes(usuario.id, 6)
  const historial = previos.length
    ? '--- Conversación reciente con ESTE usuario ---\n' +
      previos.map(m => `${m.rol === 'usuario' ? usuario.nombre : 'Orion'}: ${m.texto}`).join('\n') +
      '\n--- fin conversación ---\n'
    : ''
  const prompt = [
    `Mensaje de ${usuario.nombre} por ${canal} — ${ahoraConDia()}:`,
    '',
    texto,
    '',
    '--- Calendario (usá ESTAS fechas, no las calcules de cabeza) ---',
    calendarioReciente(),
    '--- fin calendario ---',
    '',
    historial,
    '--- Contexto en vivo (fuente de verdad, no inventes fuera de esto) ---',
    contexto,
    '--- fin contexto ---',
    mails,
    wa,
    'Respondé como Orion según ORION.md. Corto, directo, texto plano apto chat.',
    'Si corresponde ejecutar algo real, emití líneas @@ACCION (ver ORION.md).',
  ].join('\n')
  await db.guardarMensaje(usuario.id, 'usuario', texto, canal)
  const r = await callClaude(prompt)
  const acciones = parseAcciones(r)
  let visible = sacarPlomeria(r)
  if (acciones.length) {
    const res = await ejecutarAcciones(usuario, acciones)
    visible = (visible ? visible + '\n\n' : '') + res.join('\n')
  }
  // Limpio acá (no solo en Telegram) para que web y WhatsApp también reciban texto plano
  const salida = limpiarMarkdown(visible || 'listo')
  await db.guardarMensaje(usuario.id, 'orion', salida, canal)
  return salida
}

// Extrae el primer objeto JSON de una respuesta del modelo (tolera ```json y texto alrededor)
function extraerJSON(texto) {
  const limpio = texto.replace(/^```(?:json)?\s*/im, '').replace(/```\s*$/m, '')
  const i = limpio.indexOf('{')
  const j = limpio.lastIndexOf('}')
  if (i < 0 || j <= i) throw new Error('el modelo no devolvió JSON')
  return JSON.parse(limpio.slice(i, j + 1))
}

// ONBOARDING CONVERSACIONAL: el usuario cuenta su vida y qué quiere mejorar (texto libre,
// puede venir de voz transcripta). Orion arma un perfil estructurado que la web muestra
// para revisar/editar antes de guardarlo. NO guarda nada: solo propone.
export async function analizarOnboarding({ vida, mejorar }) {
  const prompt = [
    'Sos Orion. Una persona te acaba de contar quién es y qué quiere mejorar, con sus palabras.',
    '',
    '--- QUIÉN ES HOY (texto libre) ---',
    vida || '(no contestó)',
    '--- QUÉ QUIERE MEJORAR (texto libre) ---',
    mejorar || '(no contestó)',
    '--- fin ---',
    '',
    'Armá su perfil. Respondé SOLO un objeto JSON válido, sin texto alrededor, con esta forma:',
    '{',
    '  "resumen": "2-3 frases en segunda persona resumiendo quién es y a dónde quiere llegar",',
    '  "perfil": [{"pregunta": "…", "respuesta": "…"}],',
    '  "habitos": [{"nombre": "…", "tipo": "entrenamiento|medicacion|adiccion|custom", "hora_checkin": "HH:MM o null", "umbral_racha": 3, "motivo": "por qué se lo proponés"}]',
    '}',
    '',
    'Reglas:',
    '- "perfil": campos que le sirvan a un asistente para acompañarlo. Usá SIEMPRE estas dos primero:',
    '  "¿Quién sos hoy?" y "¿Qué querés mejorar?" con lo que dijo (podés prolijearlo, sin inventar).',
    '  Sumá los que surjan del relato: estudios, trabajo, salud, familia, finanzas, tiempo libre…',
    '  Nombrá cada pregunta en español, natural, terminada en "?" si es pregunta.',
    '- "habitos": SOLO los que se desprendan de lo que contó. Si dijo "entreno 3 veces por semana"',
    '  o "quiero entrenar", proponé un hábito de entrenamiento. Si mencionó una medicación, uno de',
    '  medicación (con la hora si la dijo). Si mencionó algo que quiere dejar (fumar, alcohol), tipo adiccion.',
    '  Si no mencionó ninguno, devolvé lista vacía. NO inventes hábitos que no nombró.',
    '- hora_checkin: solo si la dijo o se deduce claro (ej: "tomo la pastilla a la noche" → "22:00"). Si no, null.',
    '- No inventes datos. Si algo no lo dijo, no lo pongas.',
  ].join('\n')
  const r = await callClaude(prompt, false)
  const p = extraerJSON(r)
  return {
    resumen: String(p.resumen || ''),
    perfil: Array.isArray(p.perfil) ? p.perfil.filter(x => x?.pregunta && x?.respuesta) : [],
    habitos: Array.isArray(p.habitos) ? p.habitos.filter(x => x?.nombre) : [],
  }
}

// Guarda el perfil YA revisado por el usuario (puede haberlo editado en la web).
export async function confirmarOnboarding(usuarioId, { perfil = [], habitos = [] }) {
  if (perfil.length) await db.guardarPerfil(usuarioId, perfil)
  const creados = []
  const existentes = await db.habitosDe(usuarioId)
  for (const h of habitos) {
    if (existentes.some(e => e.nombre.toLowerCase() === String(h.nombre).toLowerCase())) continue
    const tipo = ['entrenamiento', 'medicacion', 'adiccion', 'custom'].includes(h.tipo) ? h.tipo : 'custom'
    const hora = /^\d{1,2}:\d{2}$/.test(String(h.hora_checkin || '')) ? h.hora_checkin : null
    creados.push(await db.crearHabito(usuarioId, {
      nombre: h.nombre, tipo, hora, umbral: Number(h.umbral_racha) || 3,
    }))
  }
  return { ok: true, perfil: perfil.length, habitos: creados }
}

function parseAcciones(texto) {
  const acciones = []
  const re = /^@@ACCION\s+(\w+)\s*\|?\s*(.*)$/gim
  let m
  while ((m = re.exec(texto))) {
    const params = {}
    for (const part of m[2].split('|')) {
      const i = part.indexOf('=')
      if (i > 0) params[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim()
    }
    acciones.push({ tipo: m[1].toLowerCase(), params })
  }
  return acciones
}

const parseMonto = (v) => Math.round(parseFloat(String(v || '').replace(/\./g, '').replace(',', '.')))

function parseCuando(s) {
  // "AAAA-MM-DD HH:MM" | "HH:MM" (hoy) | "en N minutos/horas/días"
  const rel = s.match(/en\s+(\d+)\s*(minuto|hora|d[ií]a)/i)
  if (rel) {
    const mult = /minuto/i.test(rel[2]) ? 60000 : /hora/i.test(rel[2]) ? 3600000 : 86400000
    return new Date(Date.now() + Number(rel[1]) * mult)
  }
  const abs = s.match(/(\d{4}-\d{2}-\d{2})?\s*(\d{1,2}:\d{2})?/)
  if (abs && (abs[1] || abs[2])) {
    const fecha = abs[1] || hoyISO()
    const hora = abs[2] || '09:00'
    return new Date(`${fecha}T${hora.padStart(5, '0')}:00-03:00`)
  }
  return null
}

async function ejecutarAcciones(usuario, acciones) {
  const out = []
  for (const a of acciones) {
    try {
      if (a.tipo === 'gasto' || a.tipo === 'ingreso' || a.tipo === 'ahorro') {
        const monto = parseMonto(a.params.monto)
        const concepto = a.params.concepto || a.params.nombre
        if (!monto || !concepto) { out.push('⚠️ operación incompleta'); continue }
        const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(a.params.fecha || '')) ? a.params.fecha : null
        const g = await db.registrarGasto(usuario.id, { monto, concepto, categoria: a.params.categoria, tipo: a.tipo, fecha })
        const cuando = fecha ? ` (${fecha.slice(8, 10)}/${fecha.slice(5, 7)})` : ''
        out.push(`${a.tipo === 'ingreso' ? '💰' : a.tipo === 'ahorro' ? '🏦' : '💸'} ${a.tipo}: ${concepto} ${plata(monto)}${cuando} [id ${g.id}]`)
      } else if (a.tipo === 'gasto_editar' || a.tipo === 'operacion_editar') {
        let id = Number(a.params.id) || null
        if (!id && (a.params.concepto || a.params.nombre)) {
          const g = await db.gastoPorConcepto(usuario.id, a.params.concepto || a.params.nombre)
          id = g?.id
        }
        if (!id) { out.push('⚠️ no supe qué movimiento editar (pasame el id o el concepto)'); continue }
        const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(a.params.fecha || '')) ? a.params.fecha : null
        const r = await db.editarGasto(usuario.id, id, {
          monto: a.params.monto ? parseMonto(a.params.monto) : null,
          concepto: a.params.nuevo_concepto || null,
          categoria: a.params.categoria || null,
          tipo: a.params.tipo || null,
          fecha,
        })
        if (!r) { out.push(`⚠️ no encontré el movimiento ${id}`); continue }
        out.push(`✏️ corregido [id ${r.id}]: ${r.concepto} ${plata(r.monto)} — ${new Date(r.fecha).toISOString().slice(0, 10)}`)
      } else if (a.tipo === 'gasto_borrar' || a.tipo === 'gasto_eliminar') {
        let id = Number(a.params.id) || null
        if (!id && (a.params.concepto || a.params.nombre)) {
          const g = await db.gastoPorConcepto(usuario.id, a.params.concepto || a.params.nombre)
          id = g?.id
        }
        if (!id) { out.push('⚠️ no supe qué movimiento borrar'); continue }
        const r = await db.borrarGasto(usuario.id, id)
        out.push(r ? `🗑️ borrado: ${r.concepto} ${plata(r.monto)}` : `⚠️ no encontré el movimiento ${id}`)
      } else if (a.tipo === 'checkin') {
        const h = await db.habitoPorNombre(usuario.id, a.params.habito || '')
        if (!h) { out.push(`⚠️ no encontré el hábito "${a.params.habito}"`); continue }
        const si = /^(si|sí|true|1)$/i.test(a.params.respuesta || '')
        await db.registrarCheckin(h.id, hoyISO(), si, a.params.nota || null)
        out.push(`${si ? '✅' : '📝'} check-in ${h.nombre}: ${si ? 'cumplido' : 'no cumplido'}`)
        if (!si) revisarRacha(usuario, h).catch(() => {})
      } else if (['habito_pause', 'habito_pausar', 'habito_reanudar', 'habito_resume',
                  'habito_delete', 'habito_borrar', 'habito_eliminar', 'habito_editar'].includes(a.tipo)) {
        const nombre = a.params.nombre || a.params.habito
        if (!nombre) { out.push('⚠️ decime qué hábito'); continue }
        const h = await db.habitoPorNombre(usuario.id, nombre)
        if (!h) { out.push(`⚠️ no encontré el hábito "${nombre}"`); continue }
        if (/pause|pausar/.test(a.tipo)) {
          await db.pausarHabito(h.id, false)
          out.push(`⏸️ ${h.nombre}: pausado (guardo el historial por si lo retomás)`)
        } else if (/reanudar|resume/.test(a.tipo)) {
          await db.pausarHabito(h.id, true)
          out.push(`▶️ ${h.nombre}: reactivado`)
        } else if (/delete|borrar|eliminar/.test(a.tipo)) {
          await db.borrarHabito(h.id)
          out.push(`🗑️ ${h.nombre}: borrado`)
        } else {
          const hora = /^\d{1,2}:\d{2}$/.test(String(a.params.hora || '')) ? a.params.hora : null
          const r = await db.editarHabito(h.id, {
            nombre: a.params.nuevo_nombre || null,
            hora_checkin: hora,
            umbral_racha: a.params.umbral ? Number(a.params.umbral) : null,
          })
          out.push(`✏️ ${r.nombre}${r.hora_checkin ? ` — check-in ${String(r.hora_checkin).slice(0, 5)}` : ''}`)
        }
      } else if (a.tipo === 'habito_add') {
        if (!a.params.nombre) { out.push('⚠️ hábito sin nombre'); continue }
        const h = await db.crearHabito(usuario.id, { nombre: a.params.nombre, tipo: a.params.tipo || 'custom', hora: a.params.hora || null })
        out.push(`➕ hábito nuevo: ${h.nombre}${h.hora_checkin ? ' (check-in ' + String(h.hora_checkin).slice(0, 5) + ')' : ''}`)
      } else if (a.tipo === 'evento_add') {
        if (!a.params.titulo || !a.params.fecha) { out.push('⚠️ evento: falta titulo o fecha'); continue }
        const fh = new Date(`${a.params.fecha}T${(a.params.hora || '09:00').padStart(5, '0')}:00-03:00`)
        const e = await db.crearEvento(usuario.id, { titulo: a.params.titulo, tipo: a.params.tipo || 'otro', fecha_hora: fh })
        out.push(`📅 agendado [${e.tipo}]: ${e.titulo} — ${fmtFecha(fh)}`)
      } else if (a.tipo === 'evento_borrar' || a.tipo === 'evento_eliminar') {
        let id = Number(a.params.id) || null
        if (!id && (a.params.titulo || a.params.nombre)) {
          const e = await db.eventoPorTitulo(usuario.id, a.params.titulo || a.params.nombre)
          id = e?.id
        }
        if (!id) { out.push('⚠️ no supe qué evento borrar'); continue }
        const r = await db.borrarEvento(usuario.id, id)
        out.push(r ? `🗑️ borrado: ${r.titulo}` : '⚠️ no encontré ese evento')
      } else if (a.tipo === 'evento_editar') {
        let id = Number(a.params.id) || null
        if (!id && (a.params.titulo || a.params.nombre)) {
          const e = await db.eventoPorTitulo(usuario.id, a.params.titulo || a.params.nombre)
          id = e?.id
        }
        if (!id) { out.push('⚠️ no supe qué evento editar'); continue }
        const fh = a.params.fecha
          ? new Date(`${a.params.fecha}T${(a.params.hora || '09:00').padStart(5, '0')}:00-03:00`) : null
        const r = await db.editarEvento(usuario.id, id, {
          titulo: a.params.nuevo_titulo || null, tipo: a.params.tipo || null, fecha_hora: fh,
        })
        out.push(r ? `✏️ ${r.titulo} — ${fmtFecha(r.fecha_hora)}` : '⚠️ no encontré ese evento')
      } else if (a.tipo === 'recordatorio_borrar' || a.tipo === 'recordatorio_eliminar') {
        let id = Number(a.params.id) || null
        if (!id && (a.params.texto || a.params.nombre)) {
          const r0 = await db.recordatorioPorTexto(usuario.id, a.params.texto || a.params.nombre)
          id = r0?.id
        }
        if (!id) { out.push('⚠️ no supe qué recordatorio borrar'); continue }
        const r = await db.borrarRecordatorio(usuario.id, id)
        out.push(r ? `🗑️ recordatorio borrado: ${r.texto}` : '⚠️ no encontré ese recordatorio')
      } else if (a.tipo === 'recordatorio') {
        const ts = parseCuando(a.params.cuando || '')
        if (!ts || !a.params.texto) { out.push('⚠️ recordatorio: falta cuando o texto'); continue }
        await db.crearRecordatorio(usuario.id, ts, a.params.texto)
        out.push(`⏰ recordatorio ${fmtFecha(ts)}: ${a.params.texto}`)
      } else if (a.tipo === 'mail' || a.tipo === 'mail_responder') {
        const { para, asunto, cuerpo } = a.params
        if (!para || !cuerpo) { out.push('⚠️ mail: falta destinatario o cuerpo'); continue }
        const porGmail = await gmailConectado(usuario.id)
        if (!porGmail && !mailDisponible()) {
          out.push('⚠️ para mandar mails conectá tu Gmail desde la web (o configurá SMTP)')
          continue
        }
        const p = await db.crearPendiente(usuario.id, {
          tipo: 'mail', destino: para, asunto: asunto || '(sin asunto)', cuerpo,
          thread_id: a.params.thread_id || null,
          in_reply_to: a.params.message_id || null,
        })
        out.push(`✉️ BORRADOR de mail para ${para}\nAsunto: ${asunto || '(sin asunto)'}\n---\n${cuerpo}\n\n(confirmalo acá o desde la web)`)
        await confirmarPorTelegram(usuario, `¿Envío el mail a ${para}?`, [
          [{ text: '📤 Enviar mail', callback_data: `pend:si:${p.id}` }, { text: '🗑 Descartar', callback_data: `pend:no:${p.id}` }],
        ])
      } else if (a.tipo === 'wa') {
        const { numero, texto } = a.params
        if (!numero || !texto) { out.push('⚠️ wa: falta numero o texto'); continue }
        if (!estadoWA(usuario.id).conectado) { out.push('⚠️ todavía no vinculaste tu WhatsApp (desde la web o /whatsapp)'); continue }
        const p = await db.crearPendiente(usuario.id, { tipo: 'wa', destino: numero, cuerpo: texto })
        out.push(`💬 BORRADOR de WhatsApp para ${numero}:\n${texto}\n\n(confirmalo acá o desde la web)`)
        await confirmarPorTelegram(usuario, `¿Envío el WhatsApp a ${numero}?`, [
          [{ text: '📤 Enviar', callback_data: `pend:si:${p.id}` }, { text: '🗑 Descartar', callback_data: `pend:no:${p.id}` }],
        ])
      } else {
        out.push(`⚠️ acción desconocida: ${a.tipo}`)
      }
    } catch (e) {
      out.push(`⚠️ ${a.tipo} falló: ${e.message}`)
    }
  }
  return out
}

// Envía por la cuenta de Gmail del usuario si la conectó; si no, cae al SMTP global.
export async function enviarMailDe(usuarioId, { para, asunto, cuerpo, threadId = null, inReplyTo = null }) {
  if (await gmailConectado(usuarioId)) {
    const id = await enviarGmail(usuarioId, { para, asunto: asunto || '(sin asunto)', cuerpo, threadId, inReplyTo })
    return { ok: true, via: 'gmail', id }
  }
  if (mailDisponible()) {
    const id = await enviarMail({ para, asunto: asunto || '(sin asunto)', cuerpo })
    return { ok: true, via: 'smtp', id }
  }
  throw new Error('el usuario no conectó Gmail y no hay SMTP configurado')
}

// Confirma o descarta un borrador. Único camino para Telegram y para la web.
export async function resolverPendiente(id, aprobar) {
  const p = await db.pendientePorId(id)
  if (!p) throw new Error('ese borrador no existe')
  if (p.estado !== 'pendiente') throw new Error(`ese borrador ya está ${p.estado}`)
  if (!aprobar) {
    await db.marcarPendiente(id, 'descartado')
    return { ok: true, estado: 'descartado', tipo: p.tipo }
  }
  if (p.tipo === 'mail') {
    const r = await enviarMailDe(p.usuario_id, {
      para: p.destino, asunto: p.asunto, cuerpo: p.cuerpo,
      threadId: p.thread_id, inReplyTo: p.in_reply_to,
    })
    await db.marcarPendiente(id, 'enviado')
    return { ok: true, estado: 'enviado', tipo: 'mail', via: r.via, destino: p.destino }
  }
  await enviarWA(p.usuario_id, p.destino, p.cuerpo)
  await db.guardarMensajeWA(p.usuario_id, {
    jid: p.destino, numero: String(p.destino).replace(/[^0-9]/g, ''),
    nombre: null, texto: p.cuerpo, entrante: false,
  })
  await db.marcarPendiente(id, 'enviado')
  return { ok: true, estado: 'enviado', tipo: 'wa', destino: p.destino }
}

async function confirmarPorTelegram(usuario, pregunta, teclado) {
  if (!bot || !usuario.telegram_chat_id) return
  await bot.sendMessage(usuario.telegram_chat_id, pregunta, { reply_markup: { inline_keyboard: teclado } }).catch(() => {})
}

// --- motor de consejos: racha fea → coaching personalizado ---
async function revisarRacha(usuario, habito) {
  const dias = await db.diasSinCumplir(habito.id)
  const umbral = habito.umbral_racha || 3
  if (dias < umbral) return
  const yaHoy = habito.ultimo_consejo && new Date(habito.ultimo_consejo).toISOString().slice(0, 10) === hoyISO()
  if (yaHoy) return
  await db.marcarConsejo(habito.id)
  const perfil = (await db.perfilDe(usuario.id)).map(p => `- ${p.pregunta} → ${p.respuesta}`).join('\n')
  const prompt = [
    `Sos Orion (ver ORION.md). ${usuario.nombre} lleva ${dias >= 999 ? 'desde que empezó' : dias + ' día(s)'} sin cumplir el hábito "${habito.nombre}" (${habito.tipo}).`,
    'Su perfil de onboarding:',
    perfil,
    '',
    'Escribile UN mensaje corto de coaching por chat: firme pero empático, usando sus propios objetivos declarados. Proponé un primer paso chico y concreto para HOY. Sin @@ACCION, solo texto.',
  ].join('\n')
  try {
    const consejo = await callClaude(prompt)
    if (usuario.telegram_chat_id) await responder(usuario.telegram_chat_id, '🧭 ' + consejo)
  } catch (e) { console.error('[consejo]', e.message) }
}

// =====================  TELEGRAM  =====================
if (bot) {
  bot.on('message', async (msg) => {
    try {
      const chatId = msg.chat.id
      let usuario = await db.usuarioPorChat(chatId)

      // Vincular: /start <token del deep link>  |  /start <email> (manda código)  |  /start
      if (msg.text && /^\/start/i.test(msg.text.trim())) {
        const arg = msg.text.trim().split(/\s+/)[1]
        let u = null

        // 1) Token del deep link: viene de la web, donde el usuario YA está logueado → confiable
        if (arg && /^[a-f0-9]{32}$/i.test(arg)) {
          u = await db.usuarioPorLinkToken(arg)
          if (!u) return responder(chatId, '⚠️ Ese link de vinculación no es válido o ya venció.\n\nEntrá a https://orion.innovacore.ar y tocá de nuevo "Vincular Telegram".')
        }

        // 2) Email: NUNCA vincula directo. Manda un código al correo para probar que es suyo.
        if (!u && arg && arg.includes('@')) {
          const destino = await db.usuarioPorEmail(arg)
          if (!mailDisponible()) {
            return responder(chatId,
              '📧 Para vincularte por email necesito mandarte un código, y el envío de mails no está configurado todavía.\n\n' +
              'Usá el botón "Vincular Telegram" en https://orion.innovacore.ar — es un solo click.')
          }
          // Respuesta idéntica exista o no la cuenta: así nadie puede averiguar qué emails están registrados
          if (destino) {
            const codigo = String(crypto.randomInt(100000, 1000000))
            await db.crearVerificacion(chatId, destino.id, hashCodigo(codigo), 10)
            enviarMail({
              para: destino.email,
              asunto: 'Tu código para vincular Telegram con Orion',
              cuerpo: `Hola ${destino.nombre},\n\nTu código para vincular Telegram con Orion es:\n\n    ${codigo}\n\nVence en 10 minutos. Escribilo en el chat del bot.\n\nSi no pediste esto, ignorá este mail: nadie puede acceder a tu cuenta sin este código.\n\n— Orion`,
            }).catch(e => console.error('[verif] no pude enviar el mail:', e.message))
          }
          return responder(chatId,
            `📬 Si ${arg} tiene una cuenta en Orion, le mandé un código de 6 dígitos.\n\n` +
            'Escribilo acá para terminar de vincular. Vence en 10 minutos.')
        }

        if (u) {
          await db.vincularChat(u.id, chatId)
          await db.generarLinkToken(u.id, null) // token de un solo uso
          await db.borrarVerificacion(chatId)
          usuario = { ...u, telegram_chat_id: String(chatId) }
        } else if (!usuario) {
          return responder(chatId,
            '👋 Para usar Orion necesito saber quién sos.\n\n' +
            '1) Entrá a https://orion.innovacore.ar y creá tu cuenta\n' +
            '2) Tocá el botón "Vincular Telegram"\n\n' +
            'Eso me conecta con tu perfil. (Si ya tenés cuenta: /start tu@email.com y te mando un código.)')
        }
        const habitos = await db.habitosDe(usuario.id)
        const perfil = await db.perfilDe(usuario.id)
        let saludo = `🌌 Hola ${usuario.nombre}, soy Orion — tu compañero de acción.\n\n`
        if (perfil.length) {
          const norte = perfil.find(p => /querés ser|queres ser|ideal/i.test(p.pregunta))
          if (norte?.respuesta) saludo += `Tu norte: "${norte.respuesta}"\n\n`
        }
        if (habitos.length) saludo += `Te voy a hacer el seguimiento de: ${habitos.map(h => h.nombre).join(', ')}.\n\n`
        saludo += 'Probá: "gasté 5000 en nafta", "recordame llamar al médico mañana 9:00", o /briefing.'
        return responder(chatId, saludo)
      }

      // Código de verificación pendiente: se chequea antes que nada
      if (msg.text && /^\s*\d{6}\s*$/.test(msg.text)) {
        const v = await db.verificacionDe(chatId)
        if (v) {
          const intentos = await db.sumarIntento(chatId)
          if (intentos > 5) {
            await db.borrarVerificacion(chatId)
            return responder(chatId, '🚫 Demasiados intentos. Pedí un código nuevo con /start tu@email.com')
          }
          if (hashCodigo(msg.text.trim()) !== v.codigo_hash) {
            return responder(chatId, `❌ Código incorrecto. Te quedan ${6 - intentos} intento(s).`)
          }
          const dueño = await db.usuarioPorId(v.usuario_id)
          await db.vincularChat(dueño.id, chatId)
          await db.borrarVerificacion(chatId)
          usuario = { ...dueño, telegram_chat_id: String(chatId) }
          return responder(chatId, `✅ Verificado. Hola ${dueño.nombre}, ya estamos conectados.\n\nProbá /briefing o contame algo ("gasté 5000 en nafta").`)
        }
      }

      if (!usuario) return responder(chatId, 'No te tengo vinculado. Mandá /start (o /start tu@email.com si ya te registraste en la web).')
      // Nota de voz o audio: lo transcribimos y seguimos como si lo hubiera escrito
      if (msg.voice || msg.audio) {
        if (!audioDisponible()) return responder(chatId, 'por ahora manejo texto 🙂')
        const media = msg.voice || msg.audio
        if ((media.duration || 0) > 300) {
          return responder(chatId, '⚠️ El audio es muy largo (máx. 5 minutos). Mandámelo más cortito.')
        }
        await bot.sendChatAction(chatId, 'typing').catch(() => {})
        try {
          const link = await bot.getFileLink(media.file_id)
          const buf = Buffer.from(await (await fetch(link)).arrayBuffer())
          const dicho = await transcribirBuffer(buf, 'ogg')
          await responder(chatId, `🎙️ "${dicho}"`)
          await bot.sendChatAction(chatId, 'typing').catch(() => {})
          const respuesta = await procesarMensaje({ usuario, texto: dicho, canal: 'Telegram (audio)' })
          return responder(chatId, respuesta)
        } catch (e) {
          console.error('[audio]', e.message)
          return responder(chatId, '⚠️ No pude entender el audio. Probá de nuevo o escribime.')
        }
      }
      if (!msg.text) return responder(chatId, 'por ahora manejo texto y audios 🙂')
      const txt = msg.text.trim()

      if (/^\/briefing/i.test(txt)) return responder(chatId, await briefing(usuario))
      if (/^\/habitos/i.test(txt)) {
        const hs = await db.habitosDe(usuario.id)
        if (!hs.length) return responder(chatId, 'No tenés hábitos cargados. Decime por ejemplo: "quiero entrenar todos los días a las 19"')
        let out = '📊 Tus hábitos:\n'
        for (const h of hs) {
          const d = await db.diasSinCumplir(h.id)
          out += `• ${h.nombre} — ${d >= 999 ? 'sin cumplimientos aún' : d === 0 ? 'al día ✅' : d + ' día(s) sin cumplir'}\n`
        }
        return responder(chatId, out)
      }
      if (/^\/eventos/i.test(txt)) {
        const evs = await db.eventosProximos(usuario.id, 30)
        if (!evs.length) return responder(chatId, 'Sin eventos próximos.')
        return responder(chatId, '📅 Próximos:\n' + evs.map(e => `• [${e.tipo}] ${e.titulo} — ${fmtFecha(e.fecha_hora)}`).join('\n'))
      }
      if (/^\/finanzas/i.test(txt)) {
        const movs = await db.gastosDelMes(usuario.id)
        if (!movs.length) return responder(chatId, 'Sin movimientos este mes.')
        const tot = { gasto: 0, ingreso: 0, ahorro: 0 }
        for (const m of movs) tot[m.tipo] += m.monto
        let out = `💵 Este mes: ingresos ${plata(tot.ingreso)} | gastos ${plata(tot.gasto)} | ahorro ${plata(tot.ahorro)}\n`
        for (const m of movs.slice(0, 15)) out += `• ${m.fecha.toISOString().slice(5, 10)} ${m.concepto} ${plata(m.monto)} (${m.tipo})\n`
        return responder(chatId, out)
      }
      if (/^\/mails?/i.test(txt)) {
        if (!gmailConfigurado()) return responder(chatId, 'Gmail todavía no está configurado en el server.')
        if (!(await gmailConectado(usuario.id))) {
          return responder(chatId, '📧 Todavía no conectaste tu Gmail.', {
            reply_markup: { inline_keyboard: [[{ text: '🔗 Conectar mi Gmail', url: urlDeConexion(usuario.id) }]] },
          })
        }
        await bot.sendChatAction(chatId, 'typing').catch(() => {})
        const mails = await listarMails(usuario.id, 8)
        if (!mails.length) return responder(chatId, 'Bandeja vacía 📭')
        let out = '📬 Últimos mails:\n'
        for (const m of mails) out += `\n${m.noLeido ? '🔵' : '⚪'} ${m.de.replace(/<.*>/, '').trim()}\n   ${m.asunto}\n   ${m.resumen.slice(0, 90)}...\n`
        out += '\nDecime "respondele a X que..." y te armo la respuesta.'
        return responder(chatId, out)
      }
      if (/^\/whatsapp/i.test(txt)) {
        const est = estadoWA(usuario.id)
        if (est.conectado) {
          return responder(chatId, `✅ Tu WhatsApp ya está vinculado${est.numero ? ` (+${est.numero})` : ''}.\nCuando te escriban, te propongo la respuesta acá.`)
        }
        await responder(chatId, '📱 Generando tu QR… (es tuyo y solo tuyo)')
        await iniciarWAUsuario(usuario.id).catch(() => {})
        await new Promise(r => setTimeout(r, 3500))
        const png = (await import('./wa.js')).qrWA(usuario.id)
        if (!png) return responder(chatId, '⚠️ No pude generar el QR. Probá de nuevo en unos segundos.')
        await bot.sendPhoto(chatId, png, {
          caption: 'Escanealo desde WhatsApp → Dispositivos vinculados.\nSe renueva cada ~30s: si vence, mandá /whatsapp otra vez.',
        }).catch(() => {})
        return
      }
      if (/^\/conectargmail/i.test(txt)) {
        if (!gmailConfigurado()) return responder(chatId, 'Gmail todavía no está configurado en el server.')
        return responder(chatId, '🔗 Conectá tu cuenta:', {
          reply_markup: { inline_keyboard: [[{ text: '📧 Conectar mi Gmail', url: urlDeConexion(usuario.id) }]] },
        })
      }
      if (/^\/gasto\s+/i.test(txt)) {
        const m = txt.match(/^\/gasto\s+\$?([\d.,]+)\s+(.+)/i)
        if (!m) return responder(chatId, 'uso: /gasto 5000 nafta')
        await db.registrarGasto(usuario.id, { monto: parseMonto(m[1]), concepto: m[2].trim() })
        return responder(chatId, `💸 gasto cargado: ${m[2].trim()} ${plata(parseMonto(m[1]))}`)
      }

      await bot.sendChatAction(chatId, 'typing').catch(() => {})
      const respuesta = await procesarMensaje({ usuario, texto: txt, canal: 'Telegram' })
      await responder(chatId, respuesta)
    } catch (e) {
      console.error('[tg]', e)
      responder(msg.chat.id, '⚠️ error: ' + e.message).catch(() => {})
    }
  })

  // Botones: check-ins de hábitos y confirmaciones de mail/WA
  bot.on('callback_query', async (cb) => {
    try {
      const [tipo, arg1, arg2] = (cb.data || '').split(':')
      const chatId = cb.message.chat.id
      const usuario = await db.usuarioPorChat(chatId)
      await bot.answerCallbackQuery(cb.id).catch(() => {})
      if (!usuario) return

      if (tipo === 'chk') {
        const habitoId = Number(arg1)
        const si = arg2 === 'si'
        await db.registrarCheckin(habitoId, hoyISO(), si)
        const hs = await db.habitosDe(usuario.id)
        const h = hs.find(x => x.id === habitoId)
        await bot.editMessageText(
          `${si ? '✅' : '📝'} ${h?.nombre || 'hábito'}: ${si ? '¡cumplido! Bien ahí 💪' : 'anotado, no pasa nada — mañana se retoma'}`,
          { chat_id: chatId, message_id: cb.message.message_id }).catch(() => {})
        if (!si && h) revisarRacha(usuario, h).catch(() => {})
      } else if (tipo === 'pend') {
        try {
          const r = await resolverPendiente(Number(arg2), arg1 === 'si')
          const txt = r.estado === 'descartado'
            ? '🗑 Borrador descartado'
            : r.tipo === 'mail' ? `📤 Mail enviado a ${r.destino} ✔️` : '📤 WhatsApp enviado ✔️'
          await bot.editMessageText(txt, { chat_id: chatId, message_id: cb.message.message_id }).catch(() => {})
        } catch (e) {
          await bot.editMessageText(`⚠️ ${e.message}`, { chat_id: chatId, message_id: cb.message.message_id }).catch(() => {})
        }
      }
    } catch (e) { console.error('[cb]', e.message) }
  })

  bot.on('polling_error', (e) => console.error('polling_error', e.message))
}

// Avisar por Telegram cuando la sesión de WhatsApp queda vinculada
onEstadoWA(async ({ usuarioId, estado, numero }) => {
  try {
    const u = await db.usuarioPorId(usuarioId)
    if (!u?.telegram_chat_id || !bot || estado !== 'conectado') return
    await responder(u.telegram_chat_id,
      `✅ WhatsApp vinculado${numero ? ` (+${numero})` : ''}.\n\n` +
      'No te voy a reenviar los mensajes (ya los tenés en el celu). Cuando quieras, preguntame ' +
      '"¿me escribió alguien?" o decime "respondele a Juan que llego tarde" y yo me encargo.')
  } catch (e) { console.error('[wa-estado]', e.message) }
})

// =====================  WHATSAPP ENTRANTE  =====================
// Los mensajes se guardan EN SILENCIO. No se reenvían a Telegram: sería ruido
// (el usuario ya los ve en su teléfono). Orion los usa cuando se los piden:
// "¿me escribió alguien?" o "respondele a X que…".
onMensajeWA(async ({ usuarioId, jid, numero, nombre, texto }) => {
  try {
    // El mensaje viene atado a la sesión de SU dueño: nunca se cruza con otro usuario.
    const usuario = await db.usuarioPorId(usuarioId)
    if (!usuario) return
    // Solo se guarda. Nada de avisar por Telegram: el usuario ya lo ve en su celular,
    // y reenviarle cada mensaje sería spam. Queda disponible para cuando pregunte.
    await db.guardarMensajeWA(usuarioId, { jid, numero, nombre, texto, entrante: true })
    console.log(`[wa:${usuarioId}] guardado de ${nombre}`)
  } catch (e) { console.error('[wa-in]', e.message) }
})

// =====================  CRONS PROACTIVOS  =====================
const preguntadosHoy = new Set() // "habitoId:fecha" ya preguntados

// Cada minuto: ¿algún hábito tiene check-in a esta hora?
cron.schedule('* * * * *', async () => {
  if (!bot) return
  try {
    const hhmm = new Date().toLocaleTimeString('es-AR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false })
    const r = await db.q(
      `SELECT h.*, u.telegram_chat_id, u.nombre AS unombre FROM habitos h
       JOIN usuarios u ON u.id = h.usuario_id
       WHERE h.activo AND h.hora_checkin IS NOT NULL AND to_char(h.hora_checkin, 'HH24:MI') = $1
         AND u.telegram_chat_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM checkins c WHERE c.habito_id = h.id AND c.fecha = CURRENT_DATE)`,
      [hhmm])
    for (const h of r.rows) {
      const k = `${h.id}:${hoyISO()}`
      if (preguntadosHoy.has(k)) continue
      preguntadosHoy.add(k)
      const emoji = h.tipo === 'entrenamiento' ? '💪' : h.tipo === 'medicacion' ? '💊' : '🎯'
      await bot.sendMessage(h.telegram_chat_id, `${emoji} ${h.unombre}, ¿${h.nombre.toLowerCase()} hoy?`, {
        reply_markup: { inline_keyboard: [[
          { text: '✅ Sí', callback_data: `chk:${h.id}:si` },
          { text: '❌ No', callback_data: `chk:${h.id}:no` },
        ]] },
      }).catch(() => {})
    }
  } catch (e) { console.error('[cron checkin]', e.message) }
}, { timezone: TZ })

// Cada minuto: recordatorios vencidos
cron.schedule('* * * * *', async () => {
  if (!bot) return
  try {
    for (const r of await db.recordatoriosVencidos()) {
      await bot.sendMessage(r.telegram_chat_id, `⏰ Recordatorio: ${r.texto}`).catch(() => {})
    }
  } catch (e) { console.error('[cron record]', e.message) }
}, { timezone: TZ })

// Cada hora: eventos que se vienen (parciales, pagos, turnos)
cron.schedule('5 * * * *', async () => {
  if (!bot) return
  try {
    for (const e of await db.eventosPorAvisar()) {
      const cuando = fmtFecha(e.fecha_hora)
      const extra = e.tipo === 'pago' ? '\n(Pagarlo por vos llega pronto 😉 — por ahora te lo recuerdo yo)'
        : e.tipo === 'parcial' ? '\n¿Armamos un plan de repaso? Decime y te organizo las horas.' : ''
      await bot.sendMessage(e.telegram_chat_id, `🔔 ${e.usuario_nombre}, se viene: [${e.tipo}] ${e.titulo} — ${cuando}${extra}`).catch(() => {})
      await db.marcarAvisado(e.id)
    }
  } catch (e) { console.error('[cron eventos]', e.message) }
}, { timezone: TZ })

// 09:30 diario: revisar rachas de todos los hábitos (consejo proactivo)
cron.schedule('30 9 * * *', async () => {
  try {
    const r = await db.q(
      `SELECT h.id AS hid, h.nombre AS hnombre, h.tipo, h.umbral_racha, h.ultimo_consejo,
              u.id AS uid, u.nombre AS unombre, u.telegram_chat_id
       FROM habitos h JOIN usuarios u ON u.id = h.usuario_id WHERE h.activo AND u.telegram_chat_id IS NOT NULL`)
    for (const row of r.rows) {
      await revisarRacha({ id: row.uid, nombre: row.unombre, telegram_chat_id: row.telegram_chat_id },
        { id: row.hid, nombre: row.hnombre, tipo: row.tipo, umbral_racha: row.umbral_racha, ultimo_consejo: row.ultimo_consejo })
    }
  } catch (e) { console.error('[cron rachas]', e.message) }
}, { timezone: TZ })

// 08:00 briefing diario
export async function briefing(usuario) {
  const [evs, recs, habitos] = await Promise.all([
    db.eventosProximos(usuario.id, 2), db.recordatoriosProximos(usuario.id), db.habitosDe(usuario.id),
  ])
  let out = `☀️ Buen día ${usuario.nombre}. Hoy:\n`
  for (const e of evs) out += `• [${e.tipo}] ${e.titulo} — ${fmtFecha(e.fecha_hora)}\n`
  for (const r of recs.slice(0, 5)) out += `• ⏰ ${fmtFecha(r.ts)} ${r.texto}\n`
  for (const h of habitos) {
    const d = await db.diasSinCumplir(h.id)
    if (d >= (h.umbral_racha || 3) && d < 999) out += `• 🧭 ${h.nombre}: van ${d} días — hoy lo damos vuelta\n`
  }
  if (out.trim().endsWith('Hoy:')) out += 'Agenda limpia. A romperla 💪'
  return out
}
cron.schedule('0 8 * * *', async () => {
  if (!bot) return
  try {
    const r = await db.q('SELECT * FROM usuarios WHERE telegram_chat_id IS NOT NULL')
    for (const u of r.rows) await responder(u.telegram_chat_id, await briefing(u))
  } catch (e) { console.error('[cron briefing]', e.message) }
}, { timezone: TZ })

// =====================  ARRANQUE  =====================
iniciarHTTP({ procesarMensaje, puerto: HTTP_PORT, enviarMailDe, resolverPendiente, briefing, revisarRacha, analizarOnboarding, confirmarOnboarding })
if (process.env.WA_ENABLED !== '0') restaurarSesiones().catch(e => console.error('[wa] no pude restaurar sesiones:', e.message))
console.log(`orion-agent corriendo — brain: ${BRAIN}, http: :${HTTP_PORT}, telegram: ${bot ? 'ON' : 'OFF'}`)
