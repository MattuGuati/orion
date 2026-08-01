-- Usuario demo genérico para el evento (fechas relativas: la racha siempre está "fresca").
-- Ejecutar después de schema.sql. Es idempotente para el usuario demo.

INSERT INTO usuarios (email, nombre) VALUES ('demo@orion.app', 'Demo')
ON CONFLICT (email) DO NOTHING;

WITH u AS (SELECT id FROM usuarios WHERE email = 'demo@orion.app')
INSERT INTO perfil (usuario_id, pregunta, respuesta)
SELECT u.id, p.pregunta, p.respuesta FROM u, (VALUES
  ('¿Quién sos hoy?',            'Estudiante y trabajador, con mil frentes abiertos y poco orden'),
  ('¿Quién querés ser?',         'Alguien constante: entrenado, al día con la facultad y sin deudas'),
  ('¿Tomás alguna medicación?',  'Sí, una pastilla todas las noches a las 22:00'),
  ('¿Tenés alguna adicción que quieras dejar?', 'Quiero bajar el cigarrillo'),
  ('¿Entrenás o querés entrenar?', 'Quiero entrenar 4 veces por semana'),
  ('¿Estudiás? ¿Qué?',           'Sí, Ingeniería en Sistemas'),
  ('¿Qué pagos recurrentes tenés?', 'Alquiler, luz (EPE) y la tarjeta')
) AS p(pregunta, respuesta)
ON CONFLICT (usuario_id, pregunta) DO NOTHING;

WITH u AS (SELECT id FROM usuarios WHERE email = 'demo@orion.app')
INSERT INTO habitos (usuario_id, tipo, nombre, hora_checkin, umbral_racha)
SELECT u.id, h.tipo, h.nombre, h.hora::time, h.umbral FROM u, (VALUES
  ('entrenamiento', 'Entrenar',            '19:00', 3),
  ('medicacion',    'Medicación nocturna', '22:00', 2)
) AS h(tipo, nombre, hora, umbral)
WHERE NOT EXISTS (SELECT 1 FROM habitos hb, u uu WHERE hb.usuario_id = uu.id);

-- Racha de 3 días sin entrenar (dispara el consejo proactivo en la demo)
INSERT INTO checkins (habito_id, fecha, respuesta)
SELECT h.id, d.fecha, false
FROM habitos h
JOIN usuarios u ON u.id = h.usuario_id AND u.email = 'demo@orion.app'
CROSS JOIN (VALUES (CURRENT_DATE - 1), (CURRENT_DATE - 2), (CURRENT_DATE - 3)) AS d(fecha)
WHERE h.tipo = 'entrenamiento'
ON CONFLICT (habito_id, fecha) DO NOTHING;

-- Medicación: ayer cumplida
INSERT INTO checkins (habito_id, fecha, respuesta)
SELECT h.id, CURRENT_DATE - 1, true
FROM habitos h
JOIN usuarios u ON u.id = h.usuario_id AND u.email = 'demo@orion.app'
WHERE h.tipo = 'medicacion'
ON CONFLICT (habito_id, fecha) DO NOTHING;

-- Eventos próximos: un parcial y un pago
WITH u AS (SELECT id FROM usuarios WHERE email = 'demo@orion.app')
INSERT INTO eventos (usuario_id, tipo, titulo, fecha_hora)
SELECT u.id, e.tipo, e.titulo, e.fh FROM u, (VALUES
  ('parcial', 'Parcial de Base de Datos', now() + interval '2 days'),
  ('pago',    'Vence la factura de luz (EPE)', now() + interval '1 day')
) AS e(tipo, titulo, fh)
WHERE NOT EXISTS (SELECT 1 FROM eventos ev, u uu WHERE ev.usuario_id = uu.id);

-- Un par de gastos del mes para que /finanzas muestre algo
WITH u AS (SELECT id FROM usuarios WHERE email = 'demo@orion.app')
INSERT INTO gastos (usuario_id, fecha, tipo, monto, concepto, categoria)
SELECT u.id, g.fecha, g.tipo, g.monto, g.concepto, g.categoria FROM u, (VALUES
  (CURRENT_DATE - 2, 'gasto',   15000, 'Supermercado', 'Comida'),
  (CURRENT_DATE - 1, 'gasto',    8000, 'Nafta',        'Auto'),
  (CURRENT_DATE - 5, 'ingreso', 450000, 'Sueldo',      'Trabajo')
) AS g(fecha, tipo, monto, concepto, categoria)
WHERE NOT EXISTS (SELECT 1 FROM gastos ga, u uu WHERE ga.usuario_id = uu.id);
