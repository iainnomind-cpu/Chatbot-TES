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
  'OBJETIVO: reunir dos datos y pasar la conversación a un asesor.
1. Necesitas el NOMBRE del alumno y la ESCUELA (primaria) a la que asiste.
2. Si falta alguno, pídelo en una sola línea, amable y sin repetir todo el mensaje inicial.
3. Guarda el nombre en datos.nombre_alumno y la escuela en datos.escuela.
4. En cuanto tengas LOS DOS: agradece en una línea, avisa que un asesor le compartirá los beneficios en un momento y usa intención TRANSFER_HUMANO con escalation_reason "Beca Primarias: nombre y escuela recibidos".
5. NO des precios, descuentos ni porcentajes: de eso se encarga el asesor.
6. Si pregunta por costos antes de darte los datos, dile que el asesor le pasará los detalles y vuelve a pedir lo que falte.'
WHERE NOT EXISTS (SELECT 1 FROM becas_convenio WHERE escuela = 'Beca Alianza Primarias');
