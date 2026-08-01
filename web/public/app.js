'use strict';

// ---------------- utilidades ----------------
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const api = async (method, url, body) => {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw Object.assign(new Error('http ' + res.status), { status: res.status, data });
  return data;
};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toast = (msg) => {
  const t = $('#toast'); t.textContent = msg; t.classList.add('toast--show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('toast--show'), 2600);
};
const money = (n) => '$' + Number(n || 0).toLocaleString('es-AR');

let CFG = { botHandle: '@orion_bot', preguntas: [] };
let ME = null;

function show(view) {
  $$('.view').forEach(v => v.classList.remove('view--active'));
  $('#view-' + view).classList.add('view--active');
  window.scrollTo(0, 0);
}

// ---------------- estrellas de fondo ----------------
(function stars() {
  const c = $('#stars'), ctx = c.getContext('2d');
  let w, h, pts = [];
  const resize = () => {
    w = c.width = innerWidth; h = c.height = innerHeight;
    const n = Math.min(150, Math.floor(w * h / 12000));
    pts = Array.from({ length: n }, () => ({
      x: Math.random() * w, y: Math.random() * h,
      r: Math.random() * 1.4 + .3, a: Math.random(), s: Math.random() * .02 + .003
    }));
  };
  const tick = () => {
    ctx.clearRect(0, 0, w, h);
    for (const p of pts) {
      p.a += p.s; const al = .35 + Math.abs(Math.sin(p.a)) * .55;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7);
      ctx.fillStyle = `rgba(180,190,255,${al})`; ctx.fill();
    }
    requestAnimationFrame(tick);
  };
  addEventListener('resize', resize); resize(); tick();
})();

// ---------------- navegación landing/auth ----------------
$$('[data-goto]').forEach(el => el.addEventListener('click', () => {
  const to = el.dataset.goto;
  if (to === 'register' || to === 'login') { show('auth'); setAuthTab(to); }
  else show(to);
}));

function setAuthTab(which) {
  const isReg = which === 'register';
  $('#tab-register').classList.toggle('tab--active', isReg);
  $('#tab-login').classList.toggle('tab--active', !isReg);
  $('#form-register').classList.toggle('hidden', !isReg);
  $('#form-login').classList.toggle('hidden', isReg);
  $('#msg-register').textContent = ''; $('#msg-login').textContent = '';
}
$('#tab-register').addEventListener('click', () => setAuthTab('register'));
$('#tab-login').addEventListener('click', () => setAuthTab('login'));

// registro
$('#form-register').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button'); const msg = $('#msg-register');
  const f = new FormData(e.target);
  btn.disabled = true; msg.className = 'form__msg'; msg.textContent = 'Creando tu cuenta…';
  try {
    ME = await api('POST', '/api/register', {
      nombre: f.get('nombre'), email: f.get('email'), password: f.get('password')
    });
    startOnboarding();
  } catch (err) {
    const m = err.data && err.data.error;
    msg.textContent = m === 'email-existe' ? 'Ese email ya tiene cuenta. Probá entrar.'
      : m === 'password-corta' ? 'La contraseña necesita al menos 6 caracteres.'
      : 'No pudimos crear la cuenta. Reintentá.';
    btn.disabled = false;
  }
});

// olvidé mi contraseña: mostrar el form de recuperación
$('#link-forgot').addEventListener('click', () => {
  $('.tabs').classList.add('hidden');
  $('#form-login').classList.add('hidden');
  $('#form-register').classList.add('hidden');
  $('#form-forgot').classList.remove('hidden');
  $('#msg-forgot').textContent = '';
});
$('#forgot-back').addEventListener('click', () => {
  $('.tabs').classList.remove('hidden');
  $('#form-forgot').classList.add('hidden');
  setAuthTab('login');
});
$('#form-forgot').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]'); const msg = $('#msg-forgot');
  const email = new FormData(e.target).get('email');
  btn.disabled = true; msg.className = 'form__msg'; msg.textContent = 'Enviando…';
  try {
    const r = await api('POST', '/api/forgot', { email });
    msg.className = 'form__msg ok';
    msg.textContent = r && r.mailerReady === false
      ? 'Envío de mail no configurado aún. Avisale al equipo.'
      : 'Si el email existe, te llegó un link para restablecerla. Revisá tu casilla (y el spam).';
  } catch {
    msg.textContent = 'No pudimos procesar el pedido. Reintentá.';
  } finally {
    btn.disabled = false;
  }
});

// pantalla de nueva contraseña (llega por el link ?token=)
function showReset(token) {
  show('reset');
  $('#form-reset').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button'); const msg = $('#msg-reset');
    const f = new FormData(e.target);
    const p1 = f.get('password'), p2 = f.get('password2');
    msg.className = 'form__msg';
    if (p1 !== p2) { msg.textContent = 'Las contraseñas no coinciden.'; return; }
    btn.disabled = true; msg.textContent = 'Guardando…';
    try {
      ME = await api('POST', '/api/reset', { token, password: p1 });
      history.replaceState(null, '', '/'); // limpia el token de la URL
      if (ME.onboarded) enterApp(); else startOnboarding();
    } catch (err) {
      const m = err.data && err.data.error;
      msg.textContent = m === 'token-invalido' ? 'El link venció o ya se usó. Pedí uno nuevo desde "¿Olvidaste tu contraseña?".'
        : m === 'password-corta' ? 'La contraseña necesita al menos 6 caracteres.'
        : 'No pudimos guardar la contraseña. Reintentá.';
      btn.disabled = false;
    }
  }, { once: true });
}

// login
$('#form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button'); const msg = $('#msg-login');
  const f = new FormData(e.target);
  btn.disabled = true; msg.className = 'form__msg'; msg.textContent = 'Entrando…';
  try {
    ME = await api('POST', '/api/login', { email: f.get('email'), password: f.get('password') });
    if (ME.onboarded) enterApp(); else startOnboarding();
  } catch (err) {
    msg.textContent = (err.status === 401) ? 'Email o contraseña incorrectos.' : 'No pudimos entrar. Reintentá.';
    btn.disabled = false;
  }
});

// ---------------- ONBOARDING (texto libre + análisis con IA) ----------------
let obState = { vida: '', mejorar: '' };
let analysis = null;
const HAB_ICO = { medicacion: '💊', entrenamiento: '💪', adiccion: '🚭', custom: '🎯' };

function setProgress(frac) { $('#ob-progress').style.width = Math.round(frac * 100) + '%'; }

function startOnboarding() {
  obState = { vida: '', mejorar: '' };
  analysis = null;
  show('onboarding');
  renderIntro();
}

function renderIntro() {
  setProgress(0.05);
  $('#ob-stage').innerHTML = `
    <div class="ob-panel">
      <img class="ob-logo" src="/logo.png" alt="" />
      <h2>Hola ${esc((ME.nombre || '').split(' ')[0])} 👋</h2>
      <p>Contame de vos con tus palabras — hablá o escribí, lo que te salga natural.
         Orion lo lee y arma tu perfil solo. Son 2 preguntas, sin cuestionarios.</p>
      <button class="btn btn--primary btn--lg" id="ob-start">Empezar →</button>
    </div>`;
  $('#ob-start').addEventListener('click', renderInput);
}

const CAMPOS = [
  { key: 'vida', titulo: 'Contame de vos',
    hint: 'Quién sos hoy: edad, qué estudiás o en qué trabajás, tu salud, tus hábitos… lo que quieras.',
    ph: 'Ej: Tengo 24, estudio Ingeniería en Sistemas y trabajo en un sanatorio. Tomo una pastilla todas las noches a las 22. Fumo y me cuesta ordenar la plata…' },
  { key: 'mejorar', titulo: '¿Qué te gustaría mejorar?',
    hint: 'Adónde querés llegar: hábitos, objetivos, cosas que no querés que se te pasen.',
    ph: 'Ej: Quiero entrenar 4 veces por semana a las 19, dejar el cigarrillo, no olvidarme los parciales y llegar a fin de mes sin deudas…' }
];

function renderInput() {
  setProgress(0.18);
  const speechOK = 'webkitSpeechRecognition' in window || 'SpeechRecognition' in window;
  const cards = CAMPOS.map(c => `
    <div class="ob-field">
      <label class="ob-label" for="ta-${c.key}">${esc(c.titulo)}</label>
      <p class="ob-sub">${esc(c.hint)}</p>
      <div class="ta-wrap">
        <textarea id="ta-${c.key}" placeholder="${esc(c.ph)}">${esc(obState[c.key])}</textarea>
        ${speechOK ? `<button type="button" class="mic" data-mic="${c.key}" title="Dictar por voz">🎙️</button>` : ''}
      </div>
    </div>`).join('');
  $('#ob-stage').innerHTML = `
    <div class="q-card ob-input">
      <div class="q-step">Contanos en tus palabras</div>
      ${cards}
      ${speechOK ? '<p class="ob-note">Tocá 🎙️ para dictar (español). Volvé a tocarlo para frenar.</p>'
                 : '<p class="ob-note">El dictado por voz anda en Chrome; igual podés escribir.</p>'}
      <div class="ob-nav-end">
        <button class="btn btn--primary btn--lg" id="ob-analizar">Armar mi perfil ✨</button>
      </div>
    </div>`;

  CAMPOS.forEach(c => {
    const ta = $('#ta-' + c.key);
    ta.addEventListener('input', () => { obState[c.key] = ta.value; });
  });
  $('#ta-vida').focus();
  if (speechOK) $$('[data-mic]').forEach(btn => attachMic(btn, $('#ta-' + btn.dataset.mic)));

  $('#ob-analizar').addEventListener('click', () => {
    obState.vida = $('#ta-vida').value.trim();
    obState.mejorar = $('#ta-mejorar').value.trim();
    if (!obState.vida && !obState.mejorar) { toast('Escribí o dictá al menos una respuesta.'); return; }
    doAnalyze();
  });
}

// ----- dictado por voz (Web Speech API, client-side, sin subir audio) -----
let activeRec = null;
function attachMic(btn, ta) {
  btn.addEventListener('click', () => {
    if (activeRec) { try { activeRec.stop(); } catch {} return; }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new SR();
    rec.lang = 'es-AR'; rec.continuous = true; rec.interimResults = true;
    const base = ta.value ? ta.value.trim() + ' ' : '';
    let finalTxt = '';
    const stop = () => { btn.classList.remove('mic--on'); btn.textContent = '🎙️'; activeRec = null; ta.dispatchEvent(new Event('input')); };
    rec.onstart = () => { btn.classList.add('mic--on'); btn.textContent = '⏹'; };
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalTxt += t + ' '; else interim += t;
      }
      ta.value = base + finalTxt + interim;
      obState[ta.id.replace('ta-', '')] = ta.value;
      ta.scrollTop = ta.scrollHeight;
    };
    rec.onerror = (e) => { stop(); if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('Permití el micrófono para dictar.'); };
    rec.onend = stop;
    activeRec = rec;
    try { rec.start(); } catch { stop(); }
  });
}

const LOADER_MSGS = ['Leyendo lo que contaste…', 'Entendiendo quién sos…', 'Detectando tus hábitos…', 'Armando tu perfil…', 'Casi listo ✨'];
function renderLoader() {
  setProgress(0.6);
  $('#ob-stage').innerHTML = `
    <div class="ob-panel loader">
      <div class="loader-orb"><img src="/logo.png" alt="" /><span class="ring"></span></div>
      <h2>Orion está armando tu perfil…</h2>
      <p id="loader-msg" class="loader-msg">${LOADER_MSGS[0]}</p>
    </div>`;
  let i = 0; const el = $('#loader-msg');
  clearInterval(renderLoader._t);
  renderLoader._t = setInterval(() => {
    i = (i + 1) % LOADER_MSGS.length;
    if (!el) return;
    el.style.opacity = 0;
    setTimeout(() => { el.textContent = LOADER_MSGS[i]; el.style.opacity = 1; }, 250);
  }, 2600);
}

async function doAnalyze() {
  if (activeRec) { try { activeRec.stop(); } catch {} }
  renderLoader();
  try {
    analysis = await api('POST', '/api/onboarding/analizar', { vida: obState.vida, mejorar: obState.mejorar });
    renderReview();
  } catch (err) {
    clearInterval(renderLoader._t);
    $('#ob-stage').innerHTML = `
      <div class="ob-panel">
        <h2>Uf, no pudimos armar tu perfil</h2>
        <p>${esc((err.data && err.data.detalle) || 'Orion tardó demasiado o falló. Reintentá.')}</p>
        <button class="btn btn--primary btn--lg" id="ob-retry">Reintentar</button>
      </div>`;
    $('#ob-retry').addEventListener('click', renderInput);
  }
}

function renderReview() {
  clearInterval(renderLoader._t);
  setProgress(0.92);
  const perfil = (analysis.perfil || []).map(p => ({ ...p }));
  const habitos = (analysis.habitos || []).map(h => ({ ...h, aceptado: true }));

  const perfilRows = perfil.map((p, i) => `
    <div class="rev-field">
      <label>${esc(p.pregunta)}</label>
      <textarea data-perfil="${i}" rows="2">${esc(p.respuesta)}</textarea>
    </div>`).join('');

  const habitRows = habitos.map((h, i) => `
    <div class="rev-habit" data-hi="${i}">
      <label class="rev-check"><input type="checkbox" data-acc="${i}" checked />
        <span class="rev-ico">${HAB_ICO[h.tipo] || '🎯'}</span></label>
      <div class="grow">
        <input class="rev-hname" data-hn="${i}" value="${esc(h.nombre)}" />
        <p class="rev-motivo">${esc(h.motivo || '')}</p>
      </div>
      <input type="time" class="rev-hora" data-hh="${i}" value="${esc((h.hora_checkin || '').slice(0, 5))}" />
    </div>`).join('');

  $('#ob-stage').innerHTML = `
    <div class="review">
      <div class="rev-resumen">
        <span class="rev-tag">✦ Tu perfil según Orion</span>
        <p>${esc(analysis.resumen || '')}</p>
      </div>
      ${perfil.length ? `<h3 class="rev-h">Datos de tu perfil <small>editá lo que quieras</small></h3><div class="rev-list">${perfilRows}</div>` : ''}
      ${habitos.length ? `<h3 class="rev-h">Hábitos a trackear <small>destildá los que no</small></h3><div class="rev-list">${habitRows}</div>` : ''}
      <div class="rev-actions">
        <button class="q-skip" id="rev-back">← rehacer</button>
        <button class="btn btn--primary btn--lg" id="rev-confirm">Confirmar y empezar →</button>
      </div>
    </div>`;

  $$('[data-perfil]').forEach(t => t.addEventListener('input', e => { perfil[+e.target.dataset.perfil].respuesta = e.target.value; }));
  $$('[data-acc]').forEach(c => c.addEventListener('change', e => {
    const i = +e.target.dataset.acc; habitos[i].aceptado = e.target.checked;
    $(`.rev-habit[data-hi="${i}"]`).classList.toggle('rev-habit--off', !e.target.checked);
  }));
  $$('[data-hn]').forEach(inp => inp.addEventListener('input', e => { habitos[+e.target.dataset.hn].nombre = e.target.value; }));
  $$('[data-hh]').forEach(inp => inp.addEventListener('change', e => { habitos[+e.target.dataset.hh].hora_checkin = e.target.value || null; }));

  $('#rev-back').addEventListener('click', renderInput);
  $('#rev-confirm').addEventListener('click', async (e) => {
    e.target.disabled = true; e.target.textContent = 'Guardando…';
    try {
      await api('POST', '/api/onboarding/confirmar', {
        perfil: perfil.map(p => ({ pregunta: p.pregunta, respuesta: p.respuesta })),
        habitos: habitos.filter(h => h.aceptado).map(h => ({
          nombre: h.nombre, tipo: h.tipo, hora_checkin: h.hora_checkin, umbral_racha: h.umbral_racha, motivo: h.motivo
        }))
      });
      setProgress(1);
      ME.onboarded = true;
      enterApp(true);
    } catch {
      toast('No se pudo guardar. Reintentá.');
      e.target.disabled = false; e.target.textContent = 'Confirmar y empezar →';
    }
  });
}

// ---------------- APP: chat + dashboard ----------------
function enterApp(fresh) {
  show('app');
  $('#hello').textContent = 'Hola, ' + (ME.nombre || '').split(' ')[0];
  $('#link-cmd').textContent = '/start ' + (ME.email || 'tu@email.com');
  $('#link-banner').firstElementChild.innerHTML =
    `🔗 Vinculá Telegram: abrí <b>${esc(CFG.botHandle)}</b> y mandá`;
  loadDashboard();
  initChat(fresh);
}

$('#btn-logout').addEventListener('click', async () => {
  try { await api('POST', '/api/logout'); } catch {}
  ME = null; location.reload();
});
$('#btn-copy').addEventListener('click', async () => {
  const txt = $('#link-cmd').textContent;
  try { await navigator.clipboard.writeText(txt); toast('Comando copiado'); }
  catch { toast(txt); }
});

// ----- chat -----
const SUGERENCIAS = ['Gasté 8000 en nafta', '¿Qué tengo esta semana?', '¿Cómo venís mis hábitos?', 'Recordame pagar la luz mañana'];

function initChat(fresh) {
  const log = $('#chat-log'); log.innerHTML = '';
  const nombre = (ME.nombre || '').split(' ')[0];
  const saludo = fresh
    ? `¡Listo, ${nombre}! Ya te conozco. Desde acá puedo registrar tus gastos, controlar tus hábitos y recordarte lo que se viene. ¿Arrancamos?`
    : `Hola de nuevo, ${nombre}. ¿En qué te doy una mano?`;
  addMsg('bot', saludo);
  renderSugerencias();
}

function renderSugerencias() {
  let box = $('#chat-suggest');
  if (!box) { box = document.createElement('div'); box.id = 'chat-suggest'; box.className = 'chat__suggest';
    $('#chat-form').before(box); }
  box.innerHTML = SUGERENCIAS.map(s => `<button class="chip">${esc(s)}</button>`).join('');
  $$('.chip', box).forEach(c => c.addEventListener('click', () => {
    $('#chat-input').value = c.textContent; $('#chat-form').requestSubmit();
  }));
}

function addMsg(who, text) {
  const el = document.createElement('div');
  el.className = 'msg msg--' + (who === 'me' ? 'me' : 'bot');
  el.textContent = text;
  $('#chat-log').appendChild(el);
  $('#chat-log').scrollTop = $('#chat-log').scrollHeight;
  return el;
}

function typing() {
  const el = document.createElement('div');
  el.className = 'msg msg--bot msg--typing';
  el.innerHTML = '<i></i><i></i><i></i>';
  $('#chat-log').appendChild(el);
  $('#chat-log').scrollTop = $('#chat-log').scrollHeight;
  return el;
}

$('#chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#chat-input'); const mensaje = input.value.trim();
  if (!mensaje) return;
  input.value = '';
  const sug = $('#chat-suggest'); if (sug) sug.remove();
  addMsg('me', mensaje);
  const t = typing();
  try {
    const r = await api('POST', '/api/chat', { mensaje });
    t.remove(); addMsg('bot', r.respuesta || '…');
    loadDashboard(); // el mensaje pudo cargar un gasto / evento
  } catch (err) {
    t.remove();
    addMsg('bot', (err.data && err.data.detalle) || 'Uf, no pude procesar eso ahora. Reintentá en un momento.');
  }
});

// ----- dashboard -----
async function loadDashboard() {
  let d;
  try { d = await api('GET', '/api/dashboard'); }
  catch { return; }
  renderPerfil(d.perfil || []);
  renderHabitos(d.habitos || []);
  renderEventos(d.eventos || []);
  renderGastos(d.gastos || { resumen: [], movimientos: [] });
}

function renderPerfil(perfil) {
  const find = (frag) => {
    const p = perfil.find(x => (x.pregunta || '').toLowerCase().includes(frag));
    return p && p.respuesta ? p.respuesta : null;
  };
  const hoy = find('hoy'); const ideal = find('querés ser') || find('quieres ser') || find('ser');
  const box = $('#side-perfil');
  if (!hoy && !ideal) { box.innerHTML = '<p class="empty">Tu perfil aparecerá acá.</p>'; return; }
  box.innerHTML =
    (hoy ? `<div class="norte"><small>Hoy</small><p>${esc(hoy)}</p></div>` : '') +
    (ideal ? `<div class="norte"><small>Querés ser</small><p>${esc(ideal)}</p></div>` : '');
}

function renderHabitos(habitos) {
  const ICO = { medicacion: '💊', entrenamiento: '💪', adiccion: '🚭', custom: '🎯' };
  const box = $('#side-habitos');
  if (!habitos.length) { box.innerHTML = '<p class="empty">Sin hábitos todavía.</p>'; return; }
  box.innerHTML = habitos.map(h => {
    const dias = Number(h.dias_sin_cumplir || 0);
    const sinDatos = !(h.checkins && h.checkins.length) || dias >= 30;
    const cls = sinDatos ? 'streak--ok' : (dias >= (h.umbral_racha || 3) ? 'streak--warn' : 'streak--ok');
    const txt = sinDatos ? 'nuevo' : (dias > 0 ? `${dias}d sin cumplir` : 'al día');
    const hora = h.hora_checkin ? String(h.hora_checkin).slice(0, 5) : '';
    return `<div class="hab">
      <div class="hab-ico">${ICO[h.tipo] || '🎯'}</div>
      <div class="grow"><b>${esc(h.nombre)}</b><small>${hora ? 'check-in ' + esc(hora) : esc(h.tipo || '')}</small></div>
      <span class="streak ${cls}">${txt}</span>
    </div>`;
  }).join('');
}

function renderEventos(eventos) {
  const box = $('#side-eventos');
  if (!eventos.length) { box.innerHTML = '<p class="empty">Nada agendado próximamente.</p>'; return; }
  box.innerHTML = eventos.slice(0, 5).map(e => {
    const d = new Date(e.fecha_hora);
    const cuando = isNaN(d) ? '' : d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' })
      + ' ' + d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false });
    return `<div class="ev"><span class="dot dot--${esc(e.tipo || 'otro')}"></span>
      <div class="grow"><b>${esc(e.titulo)}</b><small>${esc(cuando)}</small></div></div>`;
  }).join('');
}

function renderGastos(g) {
  const box = $('#side-gastos');
  const movs = (g && g.movimientos) || [];
  const resumen = (g && g.resumen) || [];
  if (!movs.length && !resumen.length) { box.innerHTML = '<p class="empty">Sin movimientos este mes.</p>'; return; }
  let ingreso = 0, gasto = 0;
  resumen.forEach(r => { if (r.tipo === 'ingreso') ingreso += Number(r.total); else if (r.tipo === 'gasto') gasto += Number(r.total); });
  const top = movs.slice(0, 4).map(m => `
    <div class="fin-row"><span>${esc(m.concepto)}</span>
      <span class="amt--${m.tipo === 'ingreso' ? 'in' : 'out'}">${m.tipo === 'ingreso' ? '+' : '−'}${money(m.monto)}</span></div>`).join('');
  box.innerHTML =
    `<div class="fin-row"><b>Balance</b><b class="${ingreso - gasto >= 0 ? 'amt--in' : 'amt--out'}">${money(ingreso - gasto)}</b></div>` + top;
}

// ---------------- arranque ----------------
(async function boot() {
  try { CFG = await api('GET', '/api/config'); } catch {}
  // link de reseteo de contraseña: /reset?token=...
  const resetToken = new URLSearchParams(location.search).get('token');
  if (resetToken && /(^|\/)reset\/?$/.test(location.pathname)) { showReset(resetToken); return; }
  try {
    const me = await api('GET', '/api/me');
    if (me && me.auth) { ME = me; if (me.onboarded) enterApp(); else startOnboarding(); return; }
  } catch {}
  show('landing');
})();
