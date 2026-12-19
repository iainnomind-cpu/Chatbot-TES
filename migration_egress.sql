-- Índices para las consultas ligeras del Inbox (revisión de cambios cada 15 s).
-- Ejecutar una vez en Supabase → SQL Editor. Es seguro correrlo varias veces.

-- "¿Qué mensajes llegaron desde la última revisión?"
CREATE INDEX IF NOT EXISTS mensajes_creado_en_idx ON mensajes (creado_en DESC);

-- Abrir un chat y refrescar sus palomitas de entrega
CREATE INDEX IF NOT EXISTS mensajes_conversacion_creado_idx ON mensajes (conversacion_id, creado_en);

-- Contar y listar los mensajes no leídos de los prospectos
CREATE INDEX IF NOT EXISTS mensajes_no_leidos_idx ON mensajes (conversacion_id)
  WHERE leido = false AND remitente = 'usuario';
