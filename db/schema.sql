-- Orion — esquema compartido bot ↔ web (Postgres)
-- La web escribe usuarios/perfil en el onboarding; el bot lee todo y escribe checkins/gastos/eventos.

CREATE TABLE IF NOT EXISTS usuarios (
  id               SERIAL PRIMARY KEY,
  email            TEXT UNIQUE NOT NULL,
  password_hash    TEXT,                -- lo maneja la web (bcrypt); el bot no lo usa
  nombre           TEXT NOT NULL,
  telegram_chat_id TEXT UNIQUE,         -- se completa cuando el usuario vincula Telegram (/start)
  wa_numero        TEXT,                -- número de WhatsApp del usuario (solo dígitos)
  creado           TIMESTAMPTZ DEFAULT now()
);

-- Respuestas del onboarding: "quién sos hoy" y "quién querés ser".
CREATE TABLE IF NOT EXISTS perfil (
  id         SERIAL PRIMARY KEY,
  usuario_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  pregunta   TEXT NOT NULL,
  respuesta  TEXT,
  UNIQUE (usuario_id, pregunta)
);

CREATE TABLE IF NOT EXISTS habitos (
  id             SERIAL PRIMARY KEY,
  usuario_id     INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  tipo           TEXT NOT NULL CHECK (tipo IN ('entrenamiento','medicacion','adiccion','custom')),
  nombre         TEXT NOT NULL,
  frecuencia     TEXT DEFAULT 'diaria',
  hora_checkin   TIME,                  -- a esta hora Orion pregunta por Telegram
  umbral_racha   INT DEFAULT 3,        -- días seguidos sin cumplir que disparan el consejo
  ultimo_consejo DATE                   -- para no aconsejar dos veces el mismo día
);

CREATE TABLE IF NOT EXISTS checkins (
  id        SERIAL PRIMARY KEY,
  habito_id INT NOT NULL REFERENCES habitos(id) ON DELETE CASCADE,
  fecha     DATE NOT NULL,
  respuesta BOOLEAN NOT NULL,
  nota      TEXT,
  UNIQUE (habito_id, fecha)
);

-- Parciales, pagos, turnos: Orion avisa cuando se acercan.
CREATE TABLE IF NOT EXISTS eventos (
  id         SERIAL PRIMARY KEY,
  usuario_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  tipo       TEXT NOT NULL CHECK (tipo IN ('parcial','pago','turno','otro')),
  titulo     TEXT NOT NULL,
  fecha_hora TIMESTAMPTZ NOT NULL,
  avisado    BOOLEAN DEFAULT false
);

CREATE TABLE IF NOT EXISTS gastos (
  id         SERIAL PRIMARY KEY,
  usuario_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  fecha      DATE NOT NULL DEFAULT CURRENT_DATE,
  tipo       TEXT NOT NULL DEFAULT 'gasto' CHECK (tipo IN ('gasto','ingreso','ahorro')),
  monto      INT NOT NULL,
  concepto   TEXT NOT NULL,
  categoria  TEXT DEFAULT 'Varios'
);

CREATE TABLE IF NOT EXISTS recordatorios (
  id         SERIAL PRIMARY KEY,
  usuario_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  ts         TIMESTAMPTZ NOT NULL,
  texto      TEXT NOT NULL,
  disparado  BOOLEAN DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_checkins_habito_fecha ON checkins (habito_id, fecha DESC);
CREATE INDEX IF NOT EXISTS idx_eventos_pendientes ON eventos (fecha_hora) WHERE NOT avisado;
CREATE INDEX IF NOT EXISTS idx_recordatorios_pend ON recordatorios (ts) WHERE NOT disparado;

-- Cuentas de Google conectadas por OAuth (una por usuario). Guarda refresh_token
-- para poder leer/enviar mails en nombre de esa persona sin volver a pedir permiso.
CREATE TABLE IF NOT EXISTS google_cuentas (
  usuario_id    INT PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  email         TEXT,
  access_token  TEXT,
  refresh_token TEXT,
  expiry        TIMESTAMPTZ,
  scopes        TEXT,
  creado        TIMESTAMPTZ DEFAULT now()
);

-- Token de un solo uso para vincular Telegram desde la web (deep link t.me/<bot>?start=<token>)
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS link_token TEXT UNIQUE;

-- Borradores esperando confirmación (mail o WhatsApp). En DB —no en memoria— para que
-- se puedan aprobar TANTO desde Telegram como desde la web, y sobrevivan reinicios.
CREATE TABLE IF NOT EXISTS pendientes (
  id          SERIAL PRIMARY KEY,
  usuario_id  INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  tipo        TEXT NOT NULL CHECK (tipo IN ('mail','wa')),
  destino     TEXT NOT NULL,
  asunto      TEXT,
  cuerpo      TEXT NOT NULL,
  thread_id   TEXT,
  in_reply_to TEXT,
  contexto    TEXT,
  estado      TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente','enviado','descartado')),
  creado      TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pendientes_usuario ON pendientes (usuario_id, estado, creado DESC);

-- Historial de WhatsApp por usuario, para que la web muestre la bandeja sin depender del teléfono.
CREATE TABLE IF NOT EXISTS wa_mensajes (
  id         SERIAL PRIMARY KEY,
  usuario_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  jid        TEXT,
  numero     TEXT,
  nombre     TEXT,
  texto      TEXT NOT NULL,
  entrante   BOOLEAN NOT NULL DEFAULT true,
  ts         TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wa_mensajes_usuario ON wa_mensajes (usuario_id, ts DESC);

-- Hábitos pausados: se dejan de trackear pero no se pierde el historial.
ALTER TABLE habitos ADD COLUMN IF NOT EXISTS activo BOOLEAN NOT NULL DEFAULT true;

-- Historial de conversación POR USUARIO. Sin esto habría que usar --continue del CLI,
-- que comparte un único hilo entre todos los usuarios (fuga de contexto entre cuentas).
CREATE TABLE IF NOT EXISTS mensajes (
  id         SERIAL PRIMARY KEY,
  usuario_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  rol        TEXT NOT NULL CHECK (rol IN ('usuario','orion')),
  texto      TEXT NOT NULL,
  canal      TEXT,
  ts         TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mensajes_usuario ON mensajes (usuario_id, ts DESC);

-- Verificación por código para vincular Telegram con un email.
-- Sin esto, cualquiera que supiera un email podía apropiarse de esa cuenta.
CREATE TABLE IF NOT EXISTS verificaciones (
  chat_id     TEXT PRIMARY KEY,
  usuario_id  INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
  codigo_hash TEXT NOT NULL,
  expira      TIMESTAMPTZ NOT NULL,
  intentos    INT NOT NULL DEFAULT 0,
  creado      TIMESTAMPTZ DEFAULT now()
);
