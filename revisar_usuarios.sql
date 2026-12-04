-- Diagnóstico de acceso al CRM ("Credenciales inválidas").
-- Ejecutar en Supabase → SQL Editor.

-- 1. ¿Existe el usuario, está activo y con qué correo exacto quedó guardado?
--    Si "activo" es false, o el correo trae mayúsculas o espacios, el login falla.
SELECT id, email, nombre, rol, activo, fecha_creacion
FROM usuarios
ORDER BY fecha_creacion;

-- 2. Reactivar y normalizar el correo (cambia el correo por el que corresponda)
-- UPDATE usuarios
-- SET activo = true, email = lower(trim(email))
-- WHERE lower(trim(email)) = 'reclut.tes2@gmail.com';

-- 3. Poner una contraseña nueva (bcrypt, igual que la que genera el CRM).
--    Cambia AMBOS valores: el correo y la contraseña nueva.
-- CREATE EXTENSION IF NOT EXISTS pgcrypto;
-- UPDATE usuarios
-- SET password_hash = crypt('CONTRASENA_NUEVA', gen_salt('bf')), activo = true
-- WHERE lower(trim(email)) = 'reclut.tes2@gmail.com';
