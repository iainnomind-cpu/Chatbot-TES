// Envíos y consultas de Instagram. META_INSTAGRAM_TOKEN puede ser de dos tipos:
//  - Token de usuario del sistema (empieza con "EAA"), de la "API de Instagram con inicio de sesión
//    unificado": va contra graph.facebook.com con el id de la cuenta de Instagram en la ruta
//    (META_INSTAGRAM_ACCOUNT_ID). Si se creó con caducidad "Nunca", no hay que renovarlo.
//  - Token de usuario de Instagram (empieza con "IG"), de la "API con inicio de sesión de Instagram":
//    va contra graph.instagram.com y caduca a los 60 días; el cron lo renueva y guarda el nuevo
//    en la tabla credenciales_meta (migration_credenciales_meta.sql).
// Sin META_INSTAGRAM_TOKEN se sigue usando el token de la Página (META_PAGE_TOKEN).

import axios from 'axios'
import { createHash } from 'crypto'
import { supabaseAdmin as supabase } from '@/lib/supabase'

const API_INSTAGRAM = 'https://graph.instagram.com/v23.0'
const API_FACEBOOK = 'https://graph.facebook.com/v23.0'
const API_PAGINA = 'https://graph.facebook.com/v20.0'
const CLAVE_TOKEN = 'instagram_token'
const DIAS_ENTRE_RENOVACIONES = 7
const MINUTOS_CACHE = 10

let cacheToken = null // { token, hasta }

// Identifica qué token de Vercel dio origen al guardado, sin guardar el token de Vercel en sí
const huella = (token) => createHash('sha256').update(token).digest('hex').slice(0, 16)
const esTokenDeInstagram = (token) => /^IG/.test(token || '')

async function leerTokenGuardado() {
  const { data, error } = await supabase
    .from('credenciales_meta')
    .select('valor, base, actualizado_en')
    .eq('clave', CLAVE_TOKEN)
    .maybeSingle()
  if (error) throw error
  return data
}

// Token vigente. Para tokens de Instagram, el renovado que está en la base, salvo que en Vercel se
// haya puesto uno nuevo después (en ese caso manda el de Vercel). null si no hay META_INSTAGRAM_TOKEN.
export async function obtenerTokenInstagram() {
  const tokenVercel = process.env.META_INSTAGRAM_TOKEN?.trim()
  if (!tokenVercel) return null
  if (!esTokenDeInstagram(tokenVercel)) return tokenVercel
  if (cacheToken && cacheToken.hasta > Date.now()) return cacheToken.token

  let token = tokenVercel
  try {
    const guardado = await leerTokenGuardado()
    if (guardado?.valor && guardado.base === huella(tokenVercel)) token = guardado.valor
  } catch (e) {
    console.warn('⚠️ [IG] No se pudo leer el token renovado, se usa el de Vercel:', e.message)
  }
  cacheToken = { token, hasta: Date.now() + MINUTOS_CACHE * 60 * 1000 }
  return token
}

// Pide a Meta un token nuevo (otros 60 días) si es token de Instagram y tiene más de una semana.
// Meta solo lo permite con tokens de más de 24 h, así que el primer día puede fallar y se reintenta al siguiente.
export async function renovarTokenInstagram() {
  const tokenVercel = process.env.META_INSTAGRAM_TOKEN?.trim()
  if (!tokenVercel) return { estado: 'sin_token_instagram' }
  if (!esTokenDeInstagram(tokenVercel)) return { estado: 'token_de_sistema_no_se_renueva' }

  try {
    const guardado = await leerTokenGuardado()
    const vigente = guardado?.valor && guardado.base === huella(tokenVercel)
    if (vigente) {
      const dias = (Date.now() - new Date(guardado.actualizado_en).getTime()) / 86400000
      if (dias < DIAS_ENTRE_RENOVACIONES) return { estado: 'vigente', dias_desde_renovacion: Math.floor(dias) }
    }

    const res = await axios.get('https://graph.instagram.com/refresh_access_token', {
      params: { grant_type: 'ig_refresh_token', access_token: vigente ? guardado.valor : tokenVercel },
    })
    const nuevo = res.data?.access_token
    if (!nuevo) return { estado: 'error', detalle: 'Meta no devolvió token' }

    const { error } = await supabase.from('credenciales_meta').upsert({
      clave: CLAVE_TOKEN,
      valor: nuevo,
      base: huella(tokenVercel),
      actualizado_en: new Date().toISOString(),
    })
    if (error) throw error
    cacheToken = null
    return { estado: 'renovado', caduca_en_dias: Math.round((res.data.expires_in || 0) / 86400) }
  } catch (e) {
    const detalle = e.response?.data?.error?.message || e.message
    console.error('❌ [IG] No se pudo renovar el token de Instagram:', detalle)
    return { estado: 'error', detalle }
  }
}

// Meta codifica los ids en base64 cambiando Z + / = por ZA ZB ZC ZD
const decodificarIdMeta = (id) =>
  Buffer.from(id.replace(/Z([A-D])/g, (_, c) => ({ A: 'Z', B: '+', C: '/', D: '=' })[c]), 'base64').toString('utf8')
const codificarIdMeta = (texto) =>
  Buffer.from(texto, 'utf8').toString('base64').replace(/[Z+/=]/g, (c) => ({ Z: 'ZA', '+': 'ZB', '/': 'ZC', '=': 'ZD' })[c])

// Con dos suscripciones (inicio de sesión con Facebook y unificado) Meta manda el mismo mensaje
// dos veces, con el id en dos formatos: "ig_dm_item:..." y "new_ig_dm_item:...". Se pasan todos
// al segundo para que la base los reconozca como el mismo mensaje y no se guarde dos veces.
export function normalizarMidInstagram(mid) {
  if (!mid || typeof mid !== 'string') return mid
  try {
    const texto = decodificarIdMeta(mid)
    if (texto.startsWith('ig_dm_item:')) return codificarIdMeta('new_' + texto)
  } catch {
    // No es un id codificado: se deja igual
  }
  return mid
}

// Envía un mensaje por Instagram. `mensaje` es el objeto message de Meta ({ text } o { attachment }).
// `extra` agrega campos al cuerpo (messaging_type, tag). Devuelve la respuesta de Meta: { recipient_id, message_id }.
export async function enviarInstagram(to, mensaje, extra = {}) {
  const cuerpo = { recipient: { id: String(to) }, message: mensaje, ...extra }

  const token = await obtenerTokenInstagram()
  if (token && esTokenDeInstagram(token)) {
    const res = await axios.post(`${API_INSTAGRAM}/me/messages`, cuerpo, { headers: { Authorization: `Bearer ${token}` } })
    return conMidNormalizado(res.data)
  }
  if (token) {
    const cuenta = process.env.META_INSTAGRAM_ACCOUNT_ID?.trim()
    if (!cuenta) throw new Error('Falta configurar META_INSTAGRAM_ACCOUNT_ID (id de la cuenta de Instagram) en el servidor')
    const res = await axios.post(`${API_FACEBOOK}/${cuenta}/messages`, cuerpo, { headers: { Authorization: `Bearer ${token}` } })
    return conMidNormalizado(res.data)
  }

  const tokenPagina = process.env.META_PAGE_TOKEN
  if (!tokenPagina) throw new Error('Falta configurar META_INSTAGRAM_TOKEN en el servidor')
  const res = await axios.post(`${API_PAGINA}/me/messages`, cuerpo, { params: { access_token: tokenPagina } })
  return conMidNormalizado(res.data)
}

const conMidNormalizado = (datos) =>
  datos?.message_id ? { ...datos, message_id: normalizarMidInstagram(datos.message_id) } : datos

// Nombre y usuario de quien escribe (IGSID). Devuelve { name, username } o lanza el error de Meta.
export async function obtenerPerfilInstagram(igsid, campos = 'name,username') {
  const tokenInstagram = await obtenerTokenInstagram()
  const token = tokenInstagram || process.env.META_PAGE_TOKEN
  if (!token) return null
  const base = !tokenInstagram ? API_PAGINA : esTokenDeInstagram(tokenInstagram) ? API_INSTAGRAM : API_FACEBOOK
  const res = await axios.get(`${base}/${igsid}`, { params: { fields: campos, access_token: token } })
  return res.data
}
