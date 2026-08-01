// Postgres — única fuente de verdad de Orion (compartida con la web de onboarding)
import pg from 'pg'

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://orion:orion@127.0.0.1:5432/orion',
  max: 5,
})

export const q = (text, params) => pool.query(text, params)

// --- usuarios ---
export async function usuarioPorChat(chatId) {
  const r = await q('SELECT * FROM usuarios WHERE telegram_chat_id = $1', [String(chatId)])
  return r.rows[0] || null
}
export async function usuarioPorId(id) {
  const r = await q('SELECT * FROM usuarios WHERE id = $1', [id])
  return r.rows[0] || null
}
export async function vincularChat(usuarioId, chatId) {
  // Un chat de Telegram pertenece a un solo usuario: si estaba en otro, se lo saco primero.
  await q('UPDATE usuarios SET telegram_chat_id = NULL WHERE telegram_chat_id = $1 AND id <> $2',
    [String(chatId), usuarioId])
  await q('UPDATE usuarios SET telegram_chat_id = $2 WHERE id = $1', [usuarioId, String(chatId)])
}
export async function desvincularChat(chatId) {
  await q('UPDATE usuarios SET telegram_chat_id = NULL WHERE telegram_chat_id = $1', [String(chatId)])
}
export async function usuarioDemo() {
  const r = await q("SELECT * FROM usuarios WHERE email = 'demo@orion.app'")
  return r.rows[0] || null
}
export async function crearUsuario({ email, nombre, password_hash = null, wa_numero = null }) {
  const r = await q(
    `INSERT INTO usuarios (email, nombre, password_hash, wa_numero) VALUES ($1,$2,$3,$4)
     ON CONFLICT (email) DO UPDATE SET nombre = EXCLUDED.nombre RETURNING *`,
    [email, nombre, password_hash, wa_numero])
  return r.rows[0]
}

// --- perfil (onboarding) ---
export async function perfilDe(usuarioId) {
  const r = await q('SELECT pregunta, respuesta FROM perfil WHERE usuario_id = $1 ORDER BY id', [usuarioId])
  return r.rows
}
export async function guardarPerfil(usuarioId, respuestas) {
  for (const { pregunta, respuesta } of respuestas) {
    await q(
      `INSERT INTO perfil (usuario_id, pregunta, respuesta) VALUES ($1,$2,$3)
       ON CONFLICT (usuario_id, pregunta) DO UPDATE SET respuesta = EXCLUDED.respuesta`,
      [usuarioId, pregunta, respuesta])
  }
}

// --- hábitos + checkins ---
export async function habitosDe(usuarioId) {
  const r = await q('SELECT * FROM habitos WHERE usuario_id = $1 ORDER BY id', [usuarioId])
  return r.rows
}
export async function habitoPorNombre(usuarioId, nombre) {
  const r = await q(
    'SELECT * FROM habitos WHERE usuario_id = $1 AND nombre ILIKE $2 ORDER BY id LIMIT 1',
    [usuarioId, '%' + nombre + '%'])
  return r.rows[0] || null
}
export async function crearHabito(usuarioId, { nombre, tipo = 'custom', hora = null, umbral = 3 }) {
  const r = await q(
    'INSERT INTO habitos (usuario_id, tipo, nombre, hora_checkin, umbral_racha) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [usuarioId, tipo, nombre, hora, umbral])
  return r.rows[0]
}
export async function registrarCheckin(habitoId, fecha, respuesta, nota = null) {
  await q(
    `INSERT INTO checkins (habito_id, fecha, respuesta, nota) VALUES ($1,$2,$3,$4)
     ON CONFLICT (habito_id, fecha) DO UPDATE SET respuesta = EXCLUDED.respuesta, nota = EXCLUDED.nota`,
    [habitoId, fecha, respuesta, nota])
}
export async function checkinsRecientes(habitoId, dias = 7) {
  const r = await q(
    'SELECT fecha, respuesta, nota FROM checkins WHERE habito_id = $1 AND fecha > CURRENT_DATE - $2::int ORDER BY fecha DESC',
    [habitoId, dias])
  return r.rows
}
// Días transcurridos desde el último check-in cumplido (999 si nunca cumplió)
export async function diasSinCumplir(habitoId) {
  const r = await q(
    'SELECT CURRENT_DATE - MAX(fecha) AS dias FROM checkins WHERE habito_id = $1 AND respuesta = true', [habitoId])
  return r.rows[0]?.dias ?? 999
}
export async function marcarConsejo(habitoId) {
  await q('UPDATE habitos SET ultimo_consejo = CURRENT_DATE WHERE id = $1', [habitoId])
}

// --- eventos ---
export async function eventosProximos(usuarioId, dias = 7) {
  const r = await q(
    `SELECT * FROM eventos WHERE usuario_id = $1 AND fecha_hora BETWEEN now() AND now() + $2::int * interval '1 day' ORDER BY fecha_hora`,
    [usuarioId, dias])
  return r.rows
}
export async function eventosPorAvisar() {
  const r = await q(
    `SELECT e.*, u.telegram_chat_id, u.nombre AS usuario_nombre FROM eventos e
     JOIN usuarios u ON u.id = e.usuario_id
     WHERE NOT e.avisado AND e.fecha_hora < now() + interval '24 hours' AND u.telegram_chat_id IS NOT NULL`)
  return r.rows
}
export async function marcarAvisado(eventoId) {
  await q('UPDATE eventos SET avisado = true WHERE id = $1', [eventoId])
}
export async function crearEvento(usuarioId, { titulo, tipo = 'otro', fecha_hora }) {
  const r = await q(
    'INSERT INTO eventos (usuario_id, tipo, titulo, fecha_hora) VALUES ($1,$2,$3,$4) RETURNING *',
    [usuarioId, tipo, titulo, fecha_hora])
  return r.rows[0]
}

// --- gastos ---
export async function registrarGasto(usuarioId, { monto, concepto, categoria = 'Varios', tipo = 'gasto', fecha = null }) {
  const r = await q(
    `INSERT INTO gastos (usuario_id, tipo, monto, concepto, categoria, fecha)
     VALUES ($1,$2,$3,$4,$5, COALESCE($6::date, CURRENT_DATE)) RETURNING *`,
    [usuarioId, tipo, monto, concepto, categoria, fecha])
  return r.rows[0]
}
export async function editarGasto(usuarioId, id, { monto, concepto, categoria, tipo, fecha }) {
  const r = await q(
    `UPDATE gastos SET
       monto = COALESCE($3::int, monto),
       concepto = COALESCE($4, concepto),
       categoria = COALESCE($5, categoria),
       tipo = COALESCE($6, tipo),
       fecha = COALESCE($7::date, fecha)
     WHERE id = $2 AND usuario_id = $1 RETURNING *`,
    [usuarioId, id, monto ?? null, concepto ?? null, categoria ?? null, tipo ?? null, fecha ?? null])
  return r.rows[0] || null
}
export async function borrarGasto(usuarioId, id) {
  const r = await q('DELETE FROM gastos WHERE id = $1 AND usuario_id = $2 RETURNING *', [id, usuarioId])
  return r.rows[0] || null
}
// Busca el movimiento más reciente que coincida con el concepto (para editar sin saber el id)
export async function gastoPorConcepto(usuarioId, concepto) {
  const r = await q(
    'SELECT * FROM gastos WHERE usuario_id = $1 AND concepto ILIKE $2 ORDER BY fecha DESC, id DESC LIMIT 1',
    [usuarioId, '%' + concepto + '%'])
  return r.rows[0] || null
}
// Últimos movimientos CON id, para que Orion pueda referenciarlos y corregirlos
export async function ultimosGastos(usuarioId, limite = 12) {
  const r = await q(
    'SELECT id, fecha, tipo, monto, concepto, categoria FROM gastos WHERE usuario_id = $1 ORDER BY fecha DESC, id DESC LIMIT $2',
    [usuarioId, limite])
  return r.rows
}
export async function resumenFinanzas(usuarioId) {
  const r = await q(
    `SELECT tipo, categoria, SUM(monto)::int AS total, COUNT(*)::int AS n
     FROM gastos WHERE usuario_id = $1 AND date_trunc('month', fecha) = date_trunc('month', CURRENT_DATE)
     GROUP BY tipo, categoria ORDER BY tipo, total DESC`, [usuarioId])
  return r.rows
}
export async function gastosDelMes(usuarioId) {
  const r = await q(
    `SELECT fecha, tipo, monto, concepto, categoria FROM gastos
     WHERE usuario_id = $1 AND date_trunc('month', fecha) = date_trunc('month', CURRENT_DATE)
     ORDER BY fecha DESC, id DESC`, [usuarioId])
  return r.rows
}

// --- recordatorios ---
export async function crearRecordatorio(usuarioId, ts, texto) {
  const r = await q(
    'INSERT INTO recordatorios (usuario_id, ts, texto) VALUES ($1,$2,$3) RETURNING *', [usuarioId, ts, texto])
  return r.rows[0]
}
export async function recordatoriosVencidos() {
  const r = await q(
    `SELECT r.*, u.telegram_chat_id FROM recordatorios r
     JOIN usuarios u ON u.id = r.usuario_id
     WHERE NOT r.disparado AND r.ts <= now() AND u.telegram_chat_id IS NOT NULL`)
  if (r.rows.length) {
    await q('UPDATE recordatorios SET disparado = true WHERE id = ANY($1)', [r.rows.map(x => x.id)])
  }
  return r.rows
}
export async function recordatoriosProximos(usuarioId) {
  const r = await q(
    'SELECT ts, texto FROM recordatorios WHERE usuario_id = $1 AND NOT disparado AND ts > now() ORDER BY ts', [usuarioId])
  return r.rows
}

// --- cuentas de Google (Gmail OAuth) ---
export async function guardarGoogle(usuarioId, { email, access_token, refresh_token, expiry, scopes }) {
  await q(
    `INSERT INTO google_cuentas (usuario_id, email, access_token, refresh_token, expiry, scopes)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (usuario_id) DO UPDATE SET
       email = COALESCE(EXCLUDED.email, google_cuentas.email),
       access_token = EXCLUDED.access_token,
       -- Google solo manda refresh_token la primera vez: no lo pisamos con NULL
       refresh_token = COALESCE(EXCLUDED.refresh_token, google_cuentas.refresh_token),
       expiry = EXCLUDED.expiry,
       scopes = EXCLUDED.scopes`,
    [usuarioId, email, access_token, refresh_token, expiry, scopes])
}

export async function googleDe(usuarioId) {
  const r = await q('SELECT * FROM google_cuentas WHERE usuario_id = $1', [usuarioId])
  return r.rows[0] || null
}

export async function desconectarGoogle(usuarioId) {
  await q('DELETE FROM google_cuentas WHERE usuario_id = $1', [usuarioId])
}

// --- vinculación de Telegram por deep link ---
export async function generarLinkToken(usuarioId, token) {
  await q('UPDATE usuarios SET link_token = $2 WHERE id = $1', [usuarioId, token])
  return token
}
export async function usuarioPorLinkToken(token) {
  const r = await q('SELECT * FROM usuarios WHERE link_token = $1', [token])
  return r.rows[0] || null
}
export async function usuarioPorEmail(email) {
  const r = await q('SELECT * FROM usuarios WHERE lower(email) = lower($1)', [email])
  return r.rows[0] || null
}

// --- borradores pendientes de confirmación (mail / WhatsApp) ---
export async function crearPendiente(usuarioId, { tipo, destino, asunto = null, cuerpo, thread_id = null, in_reply_to = null, contexto = null }) {
  const r = await q(
    `INSERT INTO pendientes (usuario_id, tipo, destino, asunto, cuerpo, thread_id, in_reply_to, contexto)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [usuarioId, tipo, destino, asunto, cuerpo, thread_id, in_reply_to, contexto])
  return r.rows[0]
}
export async function pendientePorId(id) {
  const r = await q('SELECT * FROM pendientes WHERE id = $1', [id])
  return r.rows[0] || null
}
export async function pendientesDe(usuarioId) {
  const r = await q(
    "SELECT * FROM pendientes WHERE usuario_id = $1 AND estado = 'pendiente' ORDER BY creado DESC", [usuarioId])
  return r.rows
}
export async function marcarPendiente(id, estado) {
  await q('UPDATE pendientes SET estado = $2 WHERE id = $1', [id, estado])
}

// --- historial de WhatsApp ---
export async function guardarMensajeWA(usuarioId, { jid, numero, nombre, texto, entrante = true }) {
  const r = await q(
    'INSERT INTO wa_mensajes (usuario_id, jid, numero, nombre, texto, entrante) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
    [usuarioId, jid, numero, nombre, texto, entrante])
  return r.rows[0]
}
export async function mensajesWA(usuarioId, limite = 50) {
  const r = await q(
    'SELECT * FROM wa_mensajes WHERE usuario_id = $1 ORDER BY ts DESC LIMIT $2', [usuarioId, limite])
  return r.rows
}

// --- administrar hábitos (pausar / reanudar / borrar / editar) ---
export async function pausarHabito(id, activo) {
  const r = await q('UPDATE habitos SET activo = $2 WHERE id = $1 RETURNING *', [id, activo])
  return r.rows[0] || null
}
export async function borrarHabito(id) {
  const r = await q('DELETE FROM habitos WHERE id = $1 RETURNING nombre', [id])
  return r.rows[0] || null
}
export async function editarHabito(id, { nombre, hora_checkin, umbral_racha }) {
  const r = await q(
    `UPDATE habitos SET
       nombre = COALESCE($2, nombre),
       hora_checkin = COALESCE($3::time, hora_checkin),
       umbral_racha = COALESCE($4::int, umbral_racha)
     WHERE id = $1 RETURNING *`,
    [id, nombre ?? null, hora_checkin ?? null, umbral_racha ?? null])
  return r.rows[0] || null
}

// --- historial de conversación por usuario ---
export async function guardarMensaje(usuarioId, rol, texto, canal = null) {
  await q('INSERT INTO mensajes (usuario_id, rol, texto, canal) VALUES ($1,$2,$3,$4)',
    [usuarioId, rol, String(texto).slice(0, 4000), canal])
}
export async function ultimosMensajes(usuarioId, limite = 6) {
  const r = await q(
    'SELECT id, rol, texto, canal, ts FROM mensajes WHERE usuario_id = $1 ORDER BY ts DESC, id DESC LIMIT $2',
    [usuarioId, limite])
  return r.rows.reverse()
}

// --- verificación de vinculación por código ---
export async function crearVerificacion(chatId, usuarioId, codigoHash, minutos = 10) {
  await q(
    `INSERT INTO verificaciones (chat_id, usuario_id, codigo_hash, expira, intentos)
     VALUES ($1,$2,$3, now() + ($4 || ' minutes')::interval, 0)
     ON CONFLICT (chat_id) DO UPDATE SET
       usuario_id = EXCLUDED.usuario_id, codigo_hash = EXCLUDED.codigo_hash,
       expira = EXCLUDED.expira, intentos = 0, creado = now()`,
    [String(chatId), usuarioId, codigoHash, String(minutos)])
}
export async function verificacionDe(chatId) {
  const r = await q('SELECT * FROM verificaciones WHERE chat_id = $1 AND expira > now()', [String(chatId)])
  return r.rows[0] || null
}
export async function sumarIntento(chatId) {
  const r = await q(
    'UPDATE verificaciones SET intentos = intentos + 1 WHERE chat_id = $1 RETURNING intentos', [String(chatId)])
  return r.rows[0]?.intentos ?? 0
}
export async function borrarVerificacion(chatId) {
  await q('DELETE FROM verificaciones WHERE chat_id = $1', [String(chatId)])
}

// --- editar / borrar eventos y recordatorios ---
export async function eventoPorTitulo(usuarioId, titulo) {
  const r = await q(
    'SELECT * FROM eventos WHERE usuario_id = $1 AND titulo ILIKE $2 ORDER BY fecha_hora LIMIT 1',
    [usuarioId, '%' + titulo + '%'])
  return r.rows[0] || null
}
export async function borrarEvento(usuarioId, id) {
  const r = await q('DELETE FROM eventos WHERE id = $1 AND usuario_id = $2 RETURNING *', [id, usuarioId])
  return r.rows[0] || null
}
export async function editarEvento(usuarioId, id, { titulo, tipo, fecha_hora }) {
  const r = await q(
    `UPDATE eventos SET
       titulo = COALESCE($3, titulo),
       tipo = COALESCE($4, tipo),
       fecha_hora = COALESCE($5::timestamptz, fecha_hora),
       avisado = false
     WHERE id = $2 AND usuario_id = $1 RETURNING *`,
    [usuarioId, id, titulo ?? null, tipo ?? null, fecha_hora ?? null])
  return r.rows[0] || null
}
export async function recordatorioPorTexto(usuarioId, texto) {
  const r = await q(
    'SELECT * FROM recordatorios WHERE usuario_id = $1 AND NOT disparado AND texto ILIKE $2 ORDER BY ts LIMIT 1',
    [usuarioId, '%' + texto + '%'])
  return r.rows[0] || null
}
export async function borrarRecordatorio(usuarioId, id) {
  const r = await q('DELETE FROM recordatorios WHERE id = $1 AND usuario_id = $2 RETURNING *', [id, usuarioId])
  return r.rows[0] || null
}
