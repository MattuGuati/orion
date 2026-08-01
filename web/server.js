// Orion — Web (registro + onboarding + chat)
// Integra con el bot SOLO por la DB Postgres (login) y la API HTTP del agente (todo lo demás).
// No toca agent/ ni db/. Contrato: /home/mpeirano/orion/README.md
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const nodemailer = require('nodemailer');
const { Pool } = require('pg');

// carga mínima de .env (sin dependencias): KEY=VALOR por línea
(function loadEnv() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i === -1) continue;
      const k = t.slice(0, i).trim();
      let v = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
      if (process.env[k] === undefined) process.env[k] = v;
    }
  } catch { /* sin .env, se usan variables del entorno */ }
})();

const PORT = parseInt(process.env.PORT || '3002', 10);
const AGENT_URL = (process.env.AGENT_URL || 'http://127.0.0.1:18800').replace(/\/$/, '');
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_SECRET = process.env.SESSION_SECRET || 'orion-dev-secret-cambiar';
const BOT_HANDLE = process.env.BOT_HANDLE || '@orion_bot';
const WEB_URL = (process.env.WEB_URL || 'https://orion.innovacore.ar').replace(/\/$/, '');

if (!DATABASE_URL) {
  console.error('Falta DATABASE_URL en el entorno (.env).');
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL });

// ---------- reseteo de contraseña: tokens en memoria + mailer ----------
const resetTokens = new Map(); // token -> { uid, email, exp }

function sweepTokens() {
  const now = Date.now();
  for (const [t, r] of resetTokens) if (r.exp < now) resetTokens.delete(t);
}
function mailerReady() { return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS); }

let _tx = null;
function mailer() {
  if (!_tx) {
    const port = parseInt(process.env.SMTP_PORT || '465', 10);
    _tx = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
  }
  return _tx;
}

const LOGO_PATH = path.join(__dirname, 'public', 'logo.png');

async function enviarMailReset(email, nombre, link) {
  const html = `
  <div style="background:#070912;padding:32px 0;font-family:Segoe UI,Arial,sans-serif">
    <div style="max-width:480px;margin:0 auto;background:#111631;border:1px solid #2a2f55;border-radius:18px;overflow:hidden">
      <div style="padding:28px 30px 10px;text-align:center">
        <img src="cid:orionlogo" width="66" height="66" alt="Orion" style="border-radius:50%;display:block;margin:0 auto 12px" />
        <div style="font-size:22px;font-weight:700;color:#eef1ff;font-family:Segoe UI,Arial,sans-serif">Orion</div>
      </div>
      <div style="padding:8px 30px 30px;color:#c7ccf0">
        <p style="font-size:16px">Hola${nombre ? ' ' + nombre.split(' ')[0] : ''},</p>
        <p style="font-size:15px;line-height:1.6;color:#a7aede">Pediste restablecer tu contraseña. Tocá el botón para crear una nueva. El link vence en 30 minutos.</p>
        <p style="text-align:center;margin:26px 0">
          <a href="${link}" style="display:inline-block;background:linear-gradient(120deg,#7c8cff,#b57bff);color:#fff;text-decoration:none;padding:13px 26px;border-radius:999px;font-weight:600">Crear nueva contraseña</a>
        </p>
        <p style="font-size:12px;color:#727aa8;line-height:1.5">Si no fuiste vos, ignorá este mail: tu contraseña no cambia hasta que uses el link.</p>
        <p style="font-size:12px;color:#727aa8;word-break:break-all">O copiá este enlace: ${link}</p>
      </div>
    </div>
  </div>`;
  const attachments = [];
  try {
    if (fs.existsSync(LOGO_PATH)) attachments.push({ filename: 'orion.png', path: LOGO_PATH, cid: 'orionlogo' });
  } catch { /* sin logo, va sin imagen */ }
  await mailer().sendMail({
    from: `"Orion" <${process.env.SMTP_USER}>`,
    to: email,
    subject: 'Restablecé tu contraseña de Orion',
    html,
    attachments
  });
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '256kb' }));
app.use(cookieSession({
  name: 'orion.sid',
  secret: SESSION_SECRET,
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 días
  sameSite: 'lax',
  httpOnly: true
}));

// ---------- helper: llamada a la API del agente ----------
async function agent(method, ruta, body, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${AGENT_URL}${ruta}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
    const txt = await res.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch { data = txt; }
    if (!res.ok) {
      const err = new Error(`agent ${method} ${ruta} → ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- middleware de sesión ----------
function requireAuth(req, res, next) {
  if (!req.session || !req.session.uid) return res.status(401).json({ error: 'no-auth' });
  next();
}

// ---------- rutas ----------
app.get('/api/health', async (req, res) => {
  try { const h = await agent('GET', '/health'); res.json({ ok: true, agente: h }); }
  catch { res.json({ ok: true, agente: null }); }
});

app.get('/api/config', (req, res) => {
  res.json({ botHandle: BOT_HANDLE });
});

app.post('/api/register', async (req, res) => {
  try {
    const { nombre, email, password } = req.body || {};
    if (!nombre || !email || !password) return res.status(400).json({ error: 'faltan-datos' });
    if (String(password).length < 6) return res.status(400).json({ error: 'password-corta' });
    const emailNorm = String(email).trim().toLowerCase();

    // ¿ya existe con password? -> no re-registrar
    const prev = await pool.query('SELECT id, password_hash FROM usuarios WHERE email = $1', [emailNorm]);
    if (prev.rows[0] && prev.rows[0].password_hash) {
      return res.status(409).json({ error: 'email-existe' });
    }

    const hash = await bcrypt.hash(String(password), 10);
    // upsert vía API del agente (respeta su lógica); devuelve el usuario con id
    const usuario = await agent('POST', '/usuarios', { email: emailNorm, nombre: String(nombre).trim(), password_hash: hash });
    const id = usuario && (usuario.id || usuario.usuario_id);
    if (!id) throw new Error('el agente no devolvió id de usuario');

    // si el usuario ya existía sin hash (demo), asegurar el hash en DB
    if (prev.rows[0] && !prev.rows[0].password_hash) {
      await pool.query('UPDATE usuarios SET password_hash = $1, nombre = $2 WHERE id = $3', [hash, String(nombre).trim(), id]);
    }

    req.session.uid = id;
    req.session.nombre = String(nombre).trim();
    req.session.email = emailNorm;
    res.json({ id, nombre: String(nombre).trim(), email: emailNorm, onboarded: false });
  } catch (e) {
    console.error('register', e.message, e.data || '');
    res.status(500).json({ error: 'registro-fallo' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'faltan-datos' });
    const emailNorm = String(email).trim().toLowerCase();
    const q = await pool.query('SELECT id, nombre, password_hash FROM usuarios WHERE email = $1', [emailNorm]);
    const u = q.rows[0];
    if (!u || !u.password_hash) return res.status(401).json({ error: 'credenciales' });
    const ok = await bcrypt.compare(String(password), u.password_hash);
    if (!ok) return res.status(401).json({ error: 'credenciales' });
    req.session.uid = u.id;
    req.session.nombre = u.nombre;
    req.session.email = emailNorm;
    const perf = await pool.query('SELECT COUNT(*)::int AS n FROM perfil WHERE usuario_id = $1', [u.id]);
    res.json({ id: u.id, nombre: u.nombre, email: emailNorm, onboarded: perf.rows[0].n > 0 });
  } catch (e) {
    console.error('login', e.message);
    res.status(500).json({ error: 'login-fallo' });
  }
});

// Pide reseteo: genera token y manda el mail. Respuesta genérica (no revela si el email existe).
app.post('/api/forgot', async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'faltan-datos' });
  const generico = () => res.json({ ok: true, mailerReady: mailerReady() });
  try {
    sweepTokens();
    const q = await pool.query('SELECT id, nombre, password_hash FROM usuarios WHERE email = $1', [email]);
    const u = q.rows[0];
    if (u && u.password_hash) { // solo cuentas con contraseña (no la demo sin hash)
      const token = crypto.randomBytes(32).toString('hex');
      resetTokens.set(token, { uid: u.id, email, exp: Date.now() + 30 * 60 * 1000 });
      const link = `${WEB_URL}/reset?token=${token}`;
      if (mailerReady()) {
        try { await enviarMailReset(email, u.nombre, link); }
        catch (e) { console.error('reset-mail', e.message); }
      } else {
        console.warn('[forgot] SMTP no configurado. Link de reseteo para', email, '->', link);
      }
    }
    generico();
  } catch (e) {
    console.error('forgot', e.message);
    generico();
  }
});

// Aplica la nueva contraseña usando el token, y deja la sesión iniciada.
app.post('/api/reset', async (req, res) => {
  try {
    const token = String((req.body && req.body.token) || '');
    const password = String((req.body && req.body.password) || '');
    const rec = resetTokens.get(token);
    if (!rec || rec.exp < Date.now()) { resetTokens.delete(token); return res.status(400).json({ error: 'token-invalido' }); }
    if (password.length < 6) return res.status(400).json({ error: 'password-corta' });
    const hash = await bcrypt.hash(password, 10);
    await pool.query('UPDATE usuarios SET password_hash = $1 WHERE id = $2', [hash, rec.uid]);
    resetTokens.delete(token);
    const q = await pool.query('SELECT nombre FROM usuarios WHERE id = $1', [rec.uid]);
    const perf = await pool.query('SELECT COUNT(*)::int AS n FROM perfil WHERE usuario_id = $1', [rec.uid]);
    req.session.uid = rec.uid;
    req.session.email = rec.email;
    req.session.nombre = q.rows[0] ? q.rows[0].nombre : '';
    res.json({ ok: true, id: rec.uid, nombre: req.session.nombre, email: rec.email, onboarded: perf.rows[0].n > 0 });
  } catch (e) {
    console.error('reset', e.message);
    res.status(500).json({ error: 'reset-fallo' });
  }
});

app.post('/api/logout', (req, res) => { req.session = null; res.json({ ok: true }); });

app.get('/api/me', async (req, res) => {
  if (!req.session || !req.session.uid) return res.json({ auth: false });
  try {
    const perf = await pool.query('SELECT COUNT(*)::int AS n FROM perfil WHERE usuario_id = $1', [req.session.uid]);
    res.json({ auth: true, id: req.session.uid, nombre: req.session.nombre, email: req.session.email, onboarded: perf.rows[0].n > 0 });
  } catch {
    res.json({ auth: true, id: req.session.uid, nombre: req.session.nombre, email: req.session.email, onboarded: false });
  }
});

// Analiza el texto libre del onboarding con IA (el agente) -> {resumen, perfil[], habitos[]}
// Tarda 20-40s; timeout largo.
app.post('/api/onboarding/analizar', requireAuth, async (req, res) => {
  try {
    const uid = req.session.uid;
    const vida = String((req.body && req.body.vida) || '').trim();
    const mejorar = String((req.body && req.body.mejorar) || '').trim();
    if (!vida && !mejorar) return res.status(400).json({ error: 'texto-vacio' });
    const r = await agent('POST', `/onboarding/${uid}/analizar`, { vida, mejorar }, 90000);
    res.json({
      resumen: (r && r.resumen) || '',
      perfil: (r && Array.isArray(r.perfil)) ? r.perfil : [],
      habitos: (r && Array.isArray(r.habitos)) ? r.habitos : []
    });
  } catch (e) {
    console.error('analizar', e.message, e.data || '');
    const timeout = e.name === 'AbortError';
    res.status(timeout ? 504 : 502).json({
      error: timeout ? 'timeout' : 'analisis-fallo',
      detalle: 'Orion tardó demasiado en armar tu perfil. Reintentá.'
    });
  }
});

// Confirma el onboarding con lo que el usuario dejó/editó -> el agente persiste perfil + hábitos
app.post('/api/onboarding/confirmar', requireAuth, async (req, res) => {
  try {
    const uid = req.session.uid;
    const perfil = (req.body && Array.isArray(req.body.perfil))
      ? req.body.perfil
          .filter(p => p && p.pregunta && String(p.respuesta || '').trim())
          .map(p => ({ pregunta: String(p.pregunta), respuesta: String(p.respuesta).trim() }))
      : [];
    const habitos = (req.body && Array.isArray(req.body.habitos))
      ? req.body.habitos
          .filter(h => h && h.nombre)
          .map(h => ({
            nombre: String(h.nombre),
            tipo: h.tipo || 'custom',
            hora_checkin: h.hora_checkin || null,
            umbral_racha: h.umbral_racha || 3,
            motivo: h.motivo || ''
          }))
      : [];
    await agent('POST', `/onboarding/${uid}/confirmar`, { perfil, habitos }, 30000);
    res.json({ ok: true });
  } catch (e) {
    console.error('confirmar', e.message, e.data || '');
    res.status(500).json({ error: 'confirmar-fallo' });
  }
});

app.get('/api/dashboard', requireAuth, async (req, res) => {
  const uid = req.session.uid;
  const out = {};
  await Promise.all([
    agent('GET', `/perfil/${uid}`).then(d => out.perfil = d).catch(() => out.perfil = []),
    agent('GET', `/habitos/${uid}`).then(d => out.habitos = d).catch(() => out.habitos = []),
    agent('GET', `/gastos/${uid}`).then(d => out.gastos = d).catch(() => out.gastos = { resumen: [], movimientos: [] }),
    agent('GET', `/eventos/${uid}`).then(d => out.eventos = d).catch(() => out.eventos = [])
  ]);
  res.json(out);
});

app.post('/api/chat', requireAuth, async (req, res) => {
  try {
    const mensaje = String((req.body && req.body.mensaje) || '').trim();
    if (!mensaje) return res.status(400).json({ error: 'mensaje-vacio' });
    const r = await agent('POST', '/chat', { usuario_id: req.session.uid, mensaje });
    res.json({ respuesta: (r && (r.respuesta || r.reply || r.text)) || '…' });
  } catch (e) {
    console.error('chat', e.message, e.data || '');
    res.status(502).json({ error: 'chat-fallo', detalle: 'El cerebro de Orion no respondió. Reintentá en un momento.' });
  }
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Orion web escuchando en http://0.0.0.0:${PORT}  → agente ${AGENT_URL}`);
});
