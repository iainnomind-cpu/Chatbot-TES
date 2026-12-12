-- Guarda el token de Instagram que el cron renueva cada semana (caduca a los 60 días).
-- Solo hace falta si META_INSTAGRAM_TOKEN es un token de Instagram (empieza con "IG").
-- Con el token de usuario del sistema del inicio de sesión unificado ("EAA...", caducidad Nunca) no se usa.
-- Ejecutar en Supabase SQL Editor.

CREATE TABLE IF NOT EXISTS credenciales_meta (
  clave text PRIMARY KEY,
  valor text NOT NULL,
  base text,                     -- huella del token de Vercel del que salió este valor
  actualizado_en timestamp with time zone DEFAULT timezone('utc'::text, now())
);

-- Solo el servidor (service role) puede leerla: sin políticas, nadie más tiene acceso
ALTER TABLE credenciales_meta ENABLE ROW LEVEL SECURITY;
