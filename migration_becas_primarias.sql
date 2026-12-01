-- Beca Alianza Primarias: no es de una escuela fija, se le pregunta al papá a cuál asiste
-- el niño y, con el nombre y la escuela, la conversación pasa a un asesor.
-- Ejecutar en Supabase SQL Editor.

-- Instrucciones propias de cada beca (qué debe hacer Alex además de dar los textos)
ALTER TABLE becas_convenio ADD COLUMN IF NOT EXISTS instrucciones text;
-- true = el convenio es de una escuela concreta (se guarda en la ficha del prospecto)
ALTER TABLE becas_convenio ADD COLUMN IF NOT EXISTS escuela_fija boolean DEFAULT true;

UPDATE becas_convenio SET escuela_fija = true WHERE escuela_fija IS NULL;

-- "beca alianza" a secas ya no decide por ICEP: ahora hay dos becas y debe preguntar cuál
UPDATE becas_convenio
SET palabras_clave = ARRAY['beca prepa', 'beca prepas', 'beca alianza educativa icep', 'prepa icep', 'icep']
WHERE escuela = 'Prepa ICEP';

INSERT INTO becas_convenio (escuela, escuela_fija, palabras_clave, respuesta_inicial, instrucciones)
SELECT
  'Beca Alianza Primarias',
  false,
  ARRAY['beca alianza primaria', 'beca alianza primarias', 'beca primaria', 'beca primarias',
        'beca de primaria', 'beca de primarias', 'beca para primaria', 'primarias'],
  '¡Hola! 👋😊 Gracias por contactarnos y por tu interés en la Beca Alianza Primaria de Total English School 🇬🇧🎓

Con gusto te compartimos toda la información sobre los beneficios.

¿Me compartes el nombre de tu hijo(a) y la escuela a la que asiste? 😊',
  'OBJETIVO: tomar el nombre del alumno y pasar la conversación a un asesor, sin insistir.
1. El único dato indispensable es el NOMBRE del alumno. La escuela es opcional.
2. Si menciona la escuela, guárdala en datos.escuela, pero NUNCA la pidas de nuevo ni condiciones tu respuesta a ella.
3. Si todavía no sabes el nombre, pídelo UNA sola vez, en una línea amable.
4. En cuanto tengas el nombre (aunque no sepas la escuela): agradece en una línea, avisa que un asesor le compartirá los beneficios en un momento y usa intención TRANSFER_HUMANO con escalation_reason "Beca Primarias: datos recibidos".
5. Guarda el nombre en datos.nombre_alumno.
6. NO des precios, descuentos ni porcentajes: de eso se encarga el asesor.
7. Si pregunta por costos, dile que el asesor le pasará los detalles y, si falta, pide el nombre.'
WHERE NOT EXISTS (SELECT 1 FROM becas_convenio WHERE escuela = 'Beca Alianza Primarias');

-- Si la beca ya existía, deja las instrucciones al día (se puede ejecutar varias veces)
UPDATE becas_convenio SET instrucciones =
  'OBJETIVO: tomar el nombre del alumno y pasar la conversación a un asesor, sin insistir.
1. El único dato indispensable es el NOMBRE del alumno. La escuela es opcional.
2. Si menciona la escuela, guárdala en datos.escuela, pero NUNCA la pidas de nuevo ni condiciones tu respuesta a ella.
3. Si todavía no sabes el nombre, pídelo UNA sola vez, en una línea amable.
4. En cuanto tengas el nombre (aunque no sepas la escuela): agradece en una línea, avisa que un asesor le compartirá los beneficios en un momento y usa intención TRANSFER_HUMANO con escalation_reason "Beca Primarias: datos recibidos".
5. Guarda el nombre en datos.nombre_alumno.
6. NO des precios, descuentos ni porcentajes: de eso se encarga el asesor.
7. Si pregunta por costos, dile que el asesor le pasará los detalles y, si falta, pide el nombre.'
WHERE escuela = 'Beca Alianza Primarias';
