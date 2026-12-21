-- Une las conversaciones repetidas de un mismo contacto y evita que se vuelvan a crear.
-- Pasaba cuando Meta mandaba el primer mensaje dos veces al mismo tiempo (Instagram con dos
-- suscripciones): cada copia creaba su propia conversación y los mensajes se repartían entre ambas.
-- Ejecutar en Supabase SQL Editor. Se puede correr más de una vez.

BEGIN;

-- 1. Por cada contacto repetido se conserva la conversación con el mensaje más antiguo
CREATE TEMP TABLE conversaciones_repetidas ON COMMIT DROP AS
WITH primeras AS (
  SELECT c.id, c.plataforma, c.id_plataforma,
         (SELECT min(m.creado_en) FROM mensajes m WHERE m.conversacion_id = c.id) AS primer_mensaje
  FROM conversaciones c
  WHERE c.plataforma IS NOT NULL
),
orden AS (
  SELECT id,
         first_value(id) OVER (
           PARTITION BY plataforma, id_plataforma
           ORDER BY primer_mensaje NULLS LAST, id
         ) AS conservar
  FROM primeras
)
SELECT id AS sobrante, conservar FROM orden WHERE id <> conservar;

-- 2. La conversación que se queda hereda prospecto, modo humano y último movimiento de la sobrante
UPDATE conversaciones c
SET prospecto_id      = COALESCE(c.prospecto_id, s.prospecto_id),
    asignado_a_humano = COALESCE(c.asignado_a_humano, false) OR COALESCE(s.asignado_a_humano, false),
    ultimo_mensaje    = CASE WHEN s.actualizado_en > c.actualizado_en THEN s.ultimo_mensaje ELSE c.ultimo_mensaje END,
    actualizado_en    = GREATEST(c.actualizado_en, s.actualizado_en)
FROM conversaciones_repetidas r
JOIN conversaciones s ON s.id = r.sobrante
WHERE c.id = r.conservar;

-- 3. Los mensajes de la sobrante pasan a la que se queda, y la sobrante se borra
UPDATE mensajes m SET conversacion_id = r.conservar
FROM conversaciones_repetidas r
WHERE m.conversacion_id = r.sobrante;

DELETE FROM conversaciones WHERE id IN (SELECT sobrante FROM conversaciones_repetidas);

-- 4. Una sola conversación por contacto y canal
CREATE UNIQUE INDEX IF NOT EXISTS conversaciones_plataforma_contacto_unico
  ON conversaciones (plataforma, id_plataforma);

COMMIT;
