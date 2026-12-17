// WhatsApp rechaza al entregar (error 131053 "Image is invalid") las imágenes que no son
// JPG/PNG RGB de 8 bits: flyers en CMYK exportados para imprenta, PNG de 16 bits, HEIC,
// GIF o WebP animados, etc. Meta acepta el envío y falla después, así que el asesor solo
// ve "No entregado". Se vuelve a codificar en el navegador como JPG sRGB, que siempre pasa.

const MAX_BYTES = 5 * 1024 * 1024 // límite de WhatsApp para imágenes
const MAX_LADO = 4096

function cargarImagen(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decodificar')) }
    img.src = url
  })
}

function aBlob(canvas, calidad) {
  return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', calidad))
}

export async function prepararImagenParaEnvio(file) {
  let img
  try {
    img = await cargarImagen(file)
  } catch {
    throw new Error('Este formato de imagen no es compatible con WhatsApp. Conviértela a JPG o PNG e inténtalo de nuevo.')
  }

  const escala = Math.min(1, MAX_LADO / Math.max(img.naturalWidth, img.naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * escala))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * escala))
  const ctx = canvas.getContext('2d')
  // JPG no tiene transparencia: sin fondo blanco las zonas transparentes salen negras
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)

  let blob = null
  for (const calidad of [0.92, 0.85, 0.75, 0.6]) {
    blob = await aBlob(canvas, calidad)
    if (blob && blob.size <= MAX_BYTES) break
  }
  if (!blob) throw new Error('No se pudo preparar la imagen. Intenta con otro archivo.')
  if (blob.size > MAX_BYTES) throw new Error('La imagen es demasiado pesada para WhatsApp (máximo 5 MB).')

  const nombre = (file.name || 'imagen').replace(/\.[^.]+$/, '') + '.jpg'
  return new File([blob], nombre, { type: 'image/jpeg' })
}
