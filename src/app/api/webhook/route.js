// Vercel build fix - Clean version 1.0
import { NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { consultarAlex } from "@/lib/alexIA";
import { escalarAHumano } from "@/lib/prospectoSync";
import { notificarEscalamientoAdmin, notificarCitaAdmin } from "@/lib/mailer";
import { TIPOS_MEDIA_WHATSAPP, guardarMediaWhatsapp } from "@/lib/mediaWhatsapp";
import { transcribirAudio } from "@/lib/transcripcion";
import { enviarPush } from "@/lib/enviarPush";
import { quitarOfertasFueraDeEdad } from "@/lib/ofertasCursos";
import { registrarEstadoEntrega, marcarEnvio } from "@/lib/entregas";
import { normalizarCurso } from "@/lib/cursos";
import { cifrasNoAutorizadas, MENSAJE_SIN_DATO } from "@/lib/guardias";
import { etapaSugerida, etapaAAvanzar } from "@/lib/etapas";
import { construirTablaCursos } from "@/lib/tablaCursos";
import { detectarBeca, becaDeEscuela, construirContextoBeca, imagenParaRespuesta, preguntaPorBecaOPromo, construirContextoBecaAmbigua } from "@/lib/becas";
import { enviarInstagram, obtenerPerfilInstagram, normalizarMidInstagram } from "@/lib/instagram";
import axios from "axios";

export const maxDuration = 60;

export async function GET(solicitud) {
  const { searchParams } = new URL(solicitud.url);
  const modo = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const desafio = searchParams.get("hub.challenge");

  if (modo === "subscribe" && token === process.env.META_VERIFY_TOKEN) {
    return new Response(desafio, { status: 200 });
  }
  return NextResponse.json({ error: "Verificación fallida" }, { status: 403 });
}

// === HELPER FUNCTIONS PARA LOCK DISTRIBUIDO ===
const sleep = ms => new Promise(r => setTimeout(r, ms));


// === HELPER: Enviar push a todos los asesores suscritos ===
async function enviarPushAsesores({ title, body, url, tag }) {
  try {
    const { enviadas, fallidas } = await enviarPush({ title, body, url, tag });
    console.log('Push enviado:', enviadas, '| fallidas:', fallidas);
  } catch (e) {
    console.error('Error enviando push:', e.message);
  }
}

async function acquireLock(conversacionId) {
  const maxRetries = 20; // 20 * 1.5s = 30s de espera máxima
  for (let i = 0; i < maxRetries; i++) {
    const now = new Date();
    const lockTimeout = new Date(now.getTime() + 45000); // El lock dura 45s antes de expirar solo
    
    const { data } = await supabase
      .from('conversaciones')
      .update({ bot_bloqueado_hasta: lockTimeout.toISOString() })
      .eq('id', conversacionId)
      .lte('bot_bloqueado_hasta', now.toISOString()) // Solo actualiza si ya expiró el anterior o está libre
      .select('id')
      .maybeSingle();
      
    if (data && data.id) {
      return true; // Lock adquirido exitosamente
    }
    
    // Si no obtuvimos el lock, esperamos y reintentamos
    await sleep(1500);
  }
  return false; // Tiempo de espera agotado
}

async function releaseLock(conversacionId) {
  try {
    const past = new Date('2000-01-01T00:00:00Z');
    await supabase
      .from('conversaciones')
      .update({ bot_bloqueado_hasta: past.toISOString() })
      .eq('id', conversacionId);
  } catch (e) {
    console.error("Error liberando lock:", e.message);
  }
}

export async function POST(solicitud) {
  try {
    const cuerpo = await solicitud.json();

    console.log("📥 [1/10] WEBHOOK RECIBIDO — object:", cuerpo.object, "| entry count:", cuerpo.entry?.length || 0);
    // Log del payload completo para diagnóstico (solo en caso de IG/Messenger)
    if (cuerpo.object === "page" || cuerpo.object === "instagram") {
      console.log("📥 [1/10] PAYLOAD COMPLETO (IG/MSG):", JSON.stringify(cuerpo, null, 2));
    }

    let plataforma = null;
    let remitenteId = null;
    let mensajeId = null;
    let texto = "";
    let nombrePerfil = "Prospecto";
    let vieneDeAnuncio = false;
    let referralData = null; // { source_id, headline, body, source_type }
    let receptorOriginal = "me";
    let esEchoDeHumano = false;
    let appIdEcho = null; // app que mandó el mensaje, cuando Meta lo informa en el echo
    let urlArchivoEntrante = null; // URL de imagen/video enviada por el prospecto
    let tipoMensajeEntrante = "texto"; // tipo del mensaje entrante

    if (cuerpo.object === "whatsapp_business_account") {
      const entrada = cuerpo.entry?.[0];
      const cambios = entrada?.changes?.[0];
      const valor = cambios?.value;

      if (valor?.statuses && valor.statuses.length > 0) {
        for (const st of valor.statuses) {
          if (st.status === 'failed') {
            const err = st.errors?.[0] || {}
            console.error(`❌ [WA-STATUS] ENTREGA FALLIDA — wamid: ${st.id} | recipient: ${st.recipient_id}`)
            console.error(`❌ [WA-STATUS] Error code: ${err.code} | title: ${err.title} | message: ${err.message} | error_data: ${JSON.stringify(err.error_data || {})}`)
          } else {
            console.log(`📬 [WA-STATUS] Estado: ${st.status} | wamid: ${st.id} | recipient: ${st.recipient_id}`)
          }
          // Guardar el estado en el mensaje para que el inbox muestre palomitas reales
          await registrarEstadoEntrega(supabase, st)
        }
        if (!valor.messages || valor.messages.length === 0) {
          return NextResponse.json({ estado: "status_procesado" }, { status: 200 });
        }
      }

      if (valor?.messages && valor.messages.length > 0) {
        plataforma = "whatsapp";
        const msj = valor.messages[0];
        remitenteId = msj.from;

        // Normalización para México (521 -> 52)
        if (remitenteId.startsWith("521") && remitenteId.length === 13) {
          remitenteId = "52" + remitenteId.substring(3);
        }

        nombrePerfil = valor.contacts?.[0]?.profile?.name || "Prospecto";
        mensajeId = msj.id;
        if (msj.referral) {
          vieneDeAnuncio = true;
          referralData = {
            source_id: msj.referral.source_id || null,
            headline: msj.referral.headline || '',
            body: msj.referral.body || '',
            source_type: msj.referral.source_type || 'ad',
          };
          console.log('📢 [CTWA] Referral detectado:', JSON.stringify(referralData));
        }

        if (msj.type === "text") {
          texto = msj.text?.body || "";
        } else if (msj.type === "interactive") {
          texto =
            msj.interactive?.button_reply?.title ||
            msj.interactive?.list_reply?.title ||
            "";
        } else if (msj.type === "button") {
          texto = msj.button?.text || "";
        } else if (TIPOS_MEDIA_WHATSAPP[msj.type]) {
          const { tipo, etiqueta } = TIPOS_MEDIA_WHATSAPP[msj.type];
          tipoMensajeEntrante = tipo;
          texto = msj[msj.type]?.caption || etiqueta;
          const guardado = await guardarMediaWhatsapp(msj[msj.type]);
          urlArchivoEntrante = guardado?.url || null;
          console.log('📎 [WA] Archivo entrante tipo:', msj.type, '| guardado:', !!urlArchivoEntrante);

          // Nota de voz: se pasa a texto para que Alex pueda responderla como un mensaje normal
          if (tipo === 'audio' && guardado?.buffer) {
            const transcrito = await transcribirAudio(guardado.buffer, guardado.mimeType);
            if (transcrito) {
              texto = transcrito;
              console.log('🎤 [WA] Audio transcrito:', transcrito.substring(0, 80));
            } else {
              console.warn('🎤 [WA] No se pudo transcribir el audio: lo atiende un asesor');
            }
          }
        }
      }
    } else if (cuerpo.object === "page" || cuerpo.object === "instagram") {
      const entrada = cuerpo.entry?.[0];
      console.log("📥 [2/10] IG/MSG — entry.id:", entrada?.id, "| messaging count:", entrada?.messaging?.length || 0);
      if (entrada?.messaging && entrada.messaging.length > 0) {
        const evento = entrada.messaging[0];
        console.log("📥 [2/10] Evento:", JSON.stringify({
          sender: evento.sender?.id,
          recipient: evento.recipient?.id,
          hasMessage: !!evento.message,
          isEcho: evento.message?.is_echo,
          text: evento.message?.text,
          mid: evento.message?.mid,
          hasAttachments: !!evento.message?.attachments,
          hasPostback: !!evento.postback
        }));
        if (evento.message) {
          plataforma = cuerpo.object === "page" ? "messenger" : "instagram";
          if (evento.message.is_echo) {
            esEchoDeHumano = true;
            appIdEcho = evento.message.app_id ? String(evento.message.app_id) : null;
            remitenteId = String(evento.recipient?.id);
            receptorOriginal = String(evento.sender?.id);
          } else {
            remitenteId = String(evento.sender?.id);
            receptorOriginal = evento.recipient?.id ? String(evento.recipient.id) : "me";
          }
          // Instagram puede mandar el mismo mensaje dos veces con el id en otro formato
          mensajeId = plataforma === "instagram" ? normalizarMidInstagram(evento.message.mid) : evento.message.mid;
          texto = evento.message.text || "";

          if (evento.message.quick_reply) {
            texto = evento.message.quick_reply.payload || texto;
          } else if (evento.message.attachments) {
            var attach = evento.message.attachments[0];
            var attachType = (attach && attach.type) ? attach.type : '';
            var attachUrl = (attach && attach.payload) ? attach.payload.url : null;
            if (attachType === 'image') {
              tipoMensajeEntrante = 'imagen';
              urlArchivoEntrante = attachUrl;
              texto = texto || '[Imagen]';
            } else if (attachType === 'video') {
              tipoMensajeEntrante = 'video';
              urlArchivoEntrante = attachUrl;
              texto = texto || '[Video]';
            } else if (attachType === 'audio') {
              tipoMensajeEntrante = 'audio';
              urlArchivoEntrante = attachUrl;
              texto = texto || '[Audio]';
            } else if (attachType === 'file') {
              tipoMensajeEntrante = 'archivo';
              urlArchivoEntrante = attachUrl;
              texto = texto || '[Archivo]';
            } else {
              texto = texto || '[Archivo adjunto]';
            }
            console.log('📎 Attachment entrante tipo:', attachType, '| con url:', !!attachUrl);
          }
          console.log(`✅ [2/10] Parseado OK (Echo: ${esEchoDeHumano}) — plataforma:`, plataforma, "| remitenteId:", remitenteId, "| texto:", texto.substring(0, 50), "| mid:", mensajeId);
        }
      } else if (entrada?.changes && entrada.changes.length > 0) {
        // Soporte para el botón de "Probar" en Meta for Developers
        const valor = entrada.changes[0].value;
        if (valor && valor.message) {
          plataforma = cuerpo.object === "page" ? "messenger" : "instagram";
          remitenteId = String(valor.sender.id);
          // Meta siempre envía "random_mid", lo forzamos a ser único para que no lo bloquee el filtro anti-duplicados
          mensajeId = (valor.message.mid === "random_mid") ? "test_mid_" + Date.now() : (valor.message.mid || "test_mid_" + Date.now());
          texto = valor.message.text || "Mensaje de prueba";
          console.log("✅ [2/10] Parseado TEST OK — plataforma:", plataforma, "| remitenteId:", remitenteId, "| texto:", texto);
        }
      } else {
        console.log("⏭️ [2/10] Sin array messaging ni changes — evento ignorado");
      }
    }

    if (!plataforma || (!texto && !vieneDeAnuncio && !urlArchivoEntrante)) {
      console.log("⏭️ [3/10] IGNORADO — plataforma:", plataforma, "| texto:", texto ? texto.substring(0, 30) : "(vacío)", "| vieneDeAnuncio:", vieneDeAnuncio, "| urlArchivo:", !!urlArchivoEntrante);
      return NextResponse.json(
        { estado: "ignorado_o_no_soportado" },
        { status: 200 },
      );
    }

    remitenteId = String(remitenteId);
    console.log("✅ [3/10] MENSAJE ACEPTADO — plataforma:", plataforma, "| remitente:", remitenteId, "| texto:", texto.substring(0, 80));

    // Meta también manda echo de lo que envían el bot y el CRM. Solo lo escrito directo en
    // Instagram/Messenger cuenta como asesor; si no, el bot se apagaría con su propia respuesta.
    if (esEchoDeHumano && await esEchoPropio(mensajeId, appIdEcho, { plataforma, remitenteId, texto })) {
      console.log("⏭️ [ECHO] Es un mensaje que mandó la app; se ignora:", mensajeId);
      return NextResponse.json({ estado: "echo_propio_ignorado" }, { status: 200 });
    }

    if (plataforma === "messenger" || plataforma === "instagram") {
      const nombreMeta = await obtenerNombrePerfilMeta(remitenteId, plataforma);
      if (nombreMeta && nombreMeta !== "Prospecto") {
        nombrePerfil = nombreMeta;
        console.log("👤 Nombre extraído de Meta API:", nombrePerfil);
      }
    }

    let enviarRespuesta = async (to, mensaje, imagen = null, opciones = null) => {
      return await enviarMensajeMetaAPI(to, mensaje, imagen, opciones, plataforma, receptorOriginal);
    };

    // Guarda un mensaje del bot y devuelve su id para registrar después el resultado del envío
    const guardarMensajeBot = async (registro) => {
      const { data, error: errGuardar } = await supabase
        .from("mensajes")
        .insert({ remitente: "bot", tipo: "texto", ...registro })
        .select("id")
        .maybeSingle();
      if (errGuardar) console.error("❌ Error guardando mensaje del bot:", errGuardar.message);
      return data?.id || null;
    };

    let marcarEscribiendoWrapper = async (to) => {
      return await marcarEscribiendoMetaAPI(to, plataforma, receptorOriginal);
    };

    // === PASO 0: JITTER PARA EVITAR RACE CONDITIONS ===
    // Webhooks concurrentes se separan por un tiempo aleatorio
    await sleep(Math.floor(Math.random() * 2000));

    // === PASO 1: OBTENER CONVERSACIÓN ÚNICA ===
    const variantesId = remitenteId.startsWith("52")
      ? [remitenteId, remitenteId.replace("52", "521")]
      : [remitenteId];

    console.log(`🔍 [4/10] Procesando conversación para ${remitenteId}...`);
    
    // Siempre en el mismo orden: si llegaron a existir dos conversaciones del mismo contacto,
    // todos los mensajes van a la misma en vez de repartirse entre ambas
    const buscarConversacion = async () => {
      const { data } = await supabase
        .from("conversaciones")
        .select("id")
        .in("id_plataforma", variantesId)
        .eq("plataforma", plataforma)
        .order("id", { ascending: true })
        .limit(1)
        .maybeSingle();
      return data;
    };

    let convExist = await buscarConversacion();
    if (convExist) {
      console.log(`✅ [4/10] Conversación encontrada: ${convExist.id}`);
    } else {
      console.log(`🆕 [4/10] Creando nueva conversación...`);
      const { data: nuevaC, error: errNuevaC } = await supabase.from("conversaciones").insert({
        plataforma,
        id_plataforma: remitenteId,
        nombre_contacto: nombrePerfil !== "Prospecto" ? nombrePerfil : "Prospecto"
      }).select("id").maybeSingle();

      // Con el índice único (migration_conversacion_unica.sql) la segunda inserción falla con 23505
      if (errNuevaC && errNuevaC.code !== "23505") console.error("❌ Error creando conv:", errNuevaC.message);

      if (nuevaC) {
        // Sin el índice único, dos webhooks simultáneos pueden crear una cada uno:
        // se queda la primera en orden y se borra la propia si sobra
        await sleep(500);
        const elegida = await buscarConversacion();
        if (elegida && elegida.id !== nuevaC.id) {
          console.log(`♻️ [4/10] Otra petición ya creó la conversación (${elegida.id}); se descarta ${nuevaC.id}`);
          await supabase.from("conversaciones").delete().eq("id", nuevaC.id);
          convExist = elegida;
        } else {
          convExist = nuevaC;
        }
      } else {
        convExist = await buscarConversacion();
      }
    }

    if (!convExist) return NextResponse.json({ error: "No conv" }, { status: 200 });

    // === EARLY EXIT: CONVERSACION ASIGNADA A HUMANO ===
    // Saltamos lock/debounce/bot para no perder mensajes del usuario en modo humano
    if (!esEchoDeHumano) {
      const { data: convHumano } = await supabase
        .from('conversaciones')
        .select('asignado_a_humano')
        .eq('id', convExist.id)
        .single();

      if (convHumano && convHumano.asignado_a_humano) {
        const contenidoH = texto || (urlArchivoEntrante
          ? '[' + tipoMensajeEntrante.charAt(0).toUpperCase() + tipoMensajeEntrante.slice(1) + ']'
          : '');

        // Guardar mensaje directo sin lock
        const { error: errInsertH } = await supabase.from('mensajes').insert({
          conversacion_id: convExist.id,
          remitente: 'usuario',
          contenido: contenidoH,
          id_mensaje_meta: mensajeId,
          tipo: tipoMensajeEntrante,
          url_archivo: urlArchivoEntrante || null
        });
        if (errInsertH) {
          if (errInsertH.code === '23505' || (errInsertH.message && errInsertH.message.includes('duplicate'))) {
            console.log('[HUMANO DIRECTO] Duplicado:', mensajeId);
            return NextResponse.json({ estado: 'ya_procesado' }, { status: 200 });
          }
          console.error('Error insertando msg humano:', errInsertH.message);
          return NextResponse.json({ error: errInsertH.message }, { status: 500 });
        }

        // Actualizar ultimo_mensaje para que aparezca en el inbox
        await supabase.from('conversaciones').update({
          ultimo_mensaje: contenidoH.substring(0, 200),
          actualizado_en: new Date().toISOString()
        }).eq('id', convExist.id);

        // Push al asesor
        try {
          await enviarPushAsesores({
            title: 'Respuesta de ' + (nombrePerfil !== 'Prospecto' ? nombrePerfil : 'prospecto'),
            body: texto ? texto.substring(0, 100) : '[Archivo adjunto]',
            url: '/inbox?id=' + convExist.id,
            tag: 'msg-' + convExist.id
          });
        } catch(ePush) {
          console.error('Push error humano:', ePush.message);
        }

        console.log('[HUMANO DIRECTO] Guardado sin lock, conv:', convExist.id);
        return NextResponse.json({ estado: 'guardado_humano_directo' }, { status: 200 });
      }
    }

    // === PASO 2: BATALLA POR EL MENSAJE (LOCK DISTRIBUIDO) ===
    console.log(`⚔️ [5/10] Insertando mensaje para batalla: ${mensajeId}`);
    const { data: nuevoMsg, error: errMsg } = await supabase.from("mensajes").insert({
      conversacion_id: convExist.id,
      remitente: esEchoDeHumano ? "agente" : "usuario",
      contenido: texto || (urlArchivoEntrante ? "[" + tipoMensajeEntrante.charAt(0).toUpperCase() + tipoMensajeEntrante.slice(1) + "]" : ""),
      id_mensaje_meta: mensajeId,
      tipo: tipoMensajeEntrante,
      url_archivo: urlArchivoEntrante || null
    }).select("id").maybeSingle();

    if (errMsg) {
      if (errMsg.code === "23505" || errMsg.message?.includes("duplicate")) {
        console.log("⏭️ [5/10] Bloqueo por Constraint UNIQUE (Mensaje ya existe)");
        return NextResponse.json({ estado: "ya_procesado" }, { status: 200 });
      }
      console.error("❌ Error insertando mensaje:", errMsg.message);
    }

    await sleep(2000);
    const { data: misMsgsMeta } = await supabase
      .from("mensajes")
      .select("id")
      .eq("id_mensaje_meta", mensajeId)
      .order("creado_en", { ascending: true });

    if (misMsgsMeta && misMsgsMeta.length > 1 && nuevoMsg && misMsgsMeta[0].id !== nuevoMsg.id) {
      await supabase.from("mensajes").delete().eq("id", nuevoMsg.id);
      return NextResponse.json({ estado: "ya_procesado" }, { status: 200 });
    }

    // === PASO 3: ADQUIRIR LOCK DE CONVERSACIÓN ===
    // Esperamos a que la conversación esté libre para procesar (evita respuestas dobles a mensajes rápidos)
    const lockAdquirido = await acquireLock(convExist.id);
    if (!lockAdquirido) {
      console.log(`⏭️ [LOCK] No se pudo adquirir el lock para ${convExist.id} después de esperar. Abortando.`);
      return NextResponse.json({ estado: "timeout_lock" }, { status: 200 });
    }

    try {
      // === DEBOUNCE MEJORADO ===
      // Ya tenemos el lock. Verificamos si somos el mensaje MÁS RECIENTE.
      // Si el usuario envió 2 mensajes rápidos, el primero insertó, esperó el lock, lo tomó.
      // Pero si somos el primero y hay un segundo mensaje ya insertado en BD, dejamos que el segundo se encargue (que está esperando el lock).
      const { data: ultimoMsgUsuario } = await supabase
        .from("mensajes")
        .select("id_mensaje_meta, id")
        .eq("conversacion_id", convExist.id)
        .eq("remitente", "usuario")
        .order("creado_en", { ascending: false })
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (ultimoMsgUsuario && ultimoMsgUsuario.id_mensaje_meta !== mensajeId) {
        console.log(`⏭️ [DEBOUNCE] Abortando petición antigua (${mensajeId}), hay un mensaje más nuevo.`);
        return NextResponse.json({ estado: "reemplazado_por_nuevo" }, { status: 200 });
      }

      console.log(`🏆 [WINNER] Ejecución oficial para: ${mensajeId}`);

    // === ACTUALIZAR INBOX EN TIEMPO REAL ===
    // Actualizar ultimo_mensaje y actualizado_en en la tabla conversaciones para que el sidebar se ordene y muestre el mensaje inmediatamente
    await supabase.from("conversaciones").update({
      ultimo_mensaje: texto ? texto.substring(0, 200) : (urlArchivoEntrante ? "[" + tipoMensajeEntrante.charAt(0).toUpperCase() + tipoMensajeEntrante.slice(1) + "]" : (vieneDeAnuncio ? "[Anuncio]" : "[Mensaje]")),
      actualizado_en: new Date().toISOString(),
      ...(esEchoDeHumano ? { asignado_a_humano: true } : {})
    }).eq("id", convExist.id);

    if (esEchoDeHumano) {
      console.log(`⏸️ [ECHO] Mensaje del humano sincronizado. Deteniendo bot.`);
      return NextResponse.json({ estado: "echo_sincronizado" }, { status: 200 });
    }

    // Actualizar nombre si es necesario
    if (nombrePerfil && nombrePerfil !== "Prospecto") {
      await supabase.from("conversaciones").update({ nombre_contacto: nombrePerfil }).eq("id", convExist.id);
    }

    // Buscar prospecto real
    const { data: convFull } = await supabase.from("conversaciones").select("*, prospectos(*)").eq("id", convExist.id).single();
    let prosExist = convFull?.prospectos || null;
    
    if (!prosExist) {
      const { data: pTel } = await supabase.from("prospectos").select("*").eq("telefono", remitenteId).eq("canal", plataforma).maybeSingle();
      if (pTel) {
        prosExist = pTel;
        await supabase.from("conversaciones").update({ prospecto_id: pTel.id }).eq("id", convExist.id);
      }
    }

    // --- PAUSA DE BOT: SI ESTÁ ASIGNADO A HUMANO, NO CONSULTA A ALEXIA ---
    if (convFull && convFull.asignado_a_humano) {
      console.log(
        `⏸️ [7/10] Chatbot PAUSADO para ${remitenteId} (asignado a humano). Mensaje guardado en Inbox.`,
      );
      return NextResponse.json({ estado: "pausado_humano" }, { status: 200 });
    }

    // --- SKIP BOT: SI EL MENSAJE ES SOLO UN ARCHIVO/IMAGEN SIN TEXTO REAL ---
    // El bot no puede "leer" imagenes, asi que solo la guardamos y no respondemos
    const etiquetasSoloArchivo = ["[Imagen]", "[Video]", "[Audio]", "[Archivo]", "[Archivo adjunto]"];
    if ((urlArchivoEntrante || tipoMensajeEntrante !== "texto") && (!texto || etiquetasSoloArchivo.includes(texto))) {
      console.log(`[7/10] Archivo/imagen recibida sin texto real - guardada en Inbox sin respuesta del bot.`);
      // Como el bot no contesta, avisar a los asesores para que el prospecto no quede sin respuesta
      await enviarPushAsesores({
        title: 'Archivo de ' + (nombrePerfil !== 'Prospecto' ? nombrePerfil : 'prospecto'),
        body: texto || '[Archivo adjunto]',
        url: '/inbox?id=' + convExist.id,
        tag: 'msg-' + convExist.id
      });
      return NextResponse.json({ estado: "imagen_guardada" }, { status: 200 });
    }
    
    // 8. Marcar como "escribiendo..." si es posible
    await marcarEscribiendoWrapper(remitenteId);

    console.log(`🤖 [7/10] Bot ACTIVO — consultando AlexIA para ${remitenteId} en ${plataforma}`);

    // --- SE ELIMINÓ LA PAUSA AUTOMÁTICA AQUÍ ---
    // Ahora permitimos que la IA analice si el usuario solo está agradeciendo
    // o haciendo más preguntas después de agendar.
    // ---------------------------------------------------------------------

    // 4. Consultar AlexIA
    const { data: historialRaw } = await supabase
      .from("mensajes")
      .select("remitente, contenido, creado_en, id_mensaje_meta")
      .eq("conversacion_id", convExist.id)
      .order("creado_en", { ascending: false })
      .limit(40);

    let freshPros = prosExist || {};
    if (prosExist?.id) {
      const { data: pData } = await supabase
        .from("prospectos")
        .select("*")
        .eq("id", prosExist.id)
        .maybeSingle();
      if (pData) freshPros = pData;
    }

    // --- DETECCIÓN DE TRANSICIÓN AGENTE → BOT ---
    // Analizamos el historial para detectar si hubo intervención humana reciente
    // y construir un resumen de handover para que Alex retome sin confusión.
    const historialCronologico = (historialRaw || []).slice().reverse();

    let huboIntervencionHumana = false;
    let resumenHandover = "";

    // Buscar bloques de mensajes del agente humano
    const mensajesAgente = historialCronologico.filter(
      (m) => m.remitente === "humano" || m.remitente === "agente",
    );
    if (mensajesAgente.length > 0) {
      huboIntervencionHumana = true;

      // Encontrar el índice del último mensaje del agente
      const ultimoIdxAgente = historialCronologico.findLastIndex(
        (m) => m.remitente === "humano" || m.remitente === "agente",
      );

      // Extraer la "sesión humana": desde el primer msg de agente hasta el último
      const primerIdxAgente = historialCronologico.findIndex(
        (m) => m.remitente === "humano" || m.remitente === "agente",
      );
      const sesionHumana = historialCronologico.slice(
        primerIdxAgente,
        ultimoIdxAgente + 1,
      );

      // Construir resumen legible de lo que el agente habló con el cliente
      const lineasResumen = sesionHumana
        .map((m) => {
          if (m.remitente === "humano" || m.remitente === "agente") {
            return `  ASESOR dijo: "${m.contenido}"`;
          }
          return `  CLIENTE respondió: "${m.contenido}"`;
        })
        .join("\n");

      // Mensajes del usuario DESPUÉS de la última intervención del agente
      // (estos son los que el bot necesita atender ahora)
      const mensajesPendientes = historialCronologico
        .slice(ultimoIdxAgente + 1)
        .filter((m) => m.remitente === "usuario");
      const pendientesTexto =
        mensajesPendientes.length > 0
          ? mensajesPendientes.map((m) => `  - "${m.contenido}"`).join("\n")
          : "  (Ninguno — este es el primer mensaje del cliente tras la reactivación del bot)";

      resumenHandover = `
🔄 RESUMEN DE TRANSICIÓN AGENTE → BOT:
Un asesor humano tomó el control de esta conversación y ya habló con el cliente.
Aquí está TODO lo que se dijo durante la intervención humana:

${lineasResumen}

MENSAJES DEL CLIENTE PENDIENTES DE RESPUESTA (después de que el agente terminó):
${pendientesTexto}

INSTRUCCIONES CRÍTICAS PARA TI (ALEX):
1. NO saludes como si fuera la primera vez. El cliente ya estuvo hablando con un asesor.
2. LEE cuidadosamente lo que el asesor ya habló y acordó con el cliente.
3. Continúa la conversación desde el PUNTO EXACTO donde el asesor la dejó.
4. Si el asesor ya resolvió el tema, pregunta amablemente si hay algo más en lo que puedas ayudar.
5. Si el asesor dejó algo pendiente (ej: "te confirmo mañana"), reconócelo y ofrece ayuda adicional.
6. NUNCA repitas información que el asesor ya proporcionó.
7. Tu tono debe ser de continuidad natural: "¡Hola de nuevo! Veo que mi compañero ya te atendió..."
`;
    }

    // Si el prospecto escribió mientras Alex enviaba su respuesta anterior (imagen, botones...),
    // su mensaje queda en medio de esas burbujas y el modelo responde como si no lo hubiera leído.
    // Se mueven al final los mensajes del prospecto que aún no tienen respuesta.
    const idxActual = historialCronologico.findIndex((m) => m.id_mensaje_meta === mensajeId);
    let historialOrdenado = historialCronologico;
    if (idxActual > -1) {
      let ultimoNoUsuario = idxActual - 1;
      while (ultimoNoUsuario >= 0 && historialCronologico[ultimoNoUsuario].remitente === "usuario") ultimoNoUsuario--;
      const cola = historialCronologico.slice(ultimoNoUsuario + 1);
      historialOrdenado = [
        ...historialCronologico.slice(0, ultimoNoUsuario + 1),
        ...cola.filter((m) => m.remitente !== "usuario"),
        ...cola.filter((m) => m.remitente === "usuario"),
      ];
    }

    const historialFormat = historialOrdenado.map((m) => {
      if (m.remitente === "usuario") {
        return { role: "user", content: m.contenido };
      }
      // Distinguir entre bot, agente humano y seguimientos automáticos
      if (m.remitente === "humano" || m.remitente === "agente") {
        return {
          role: "assistant",
          content: `[MENSAJE DEL ASESOR HUMANO]: ${m.contenido}`,
        };
      }
      // Marcar mensajes de seguimiento automático para que la IA no los confunda con respuestas reales
      if (
        m.id_mensaje_meta &&
        String(m.id_mensaje_meta).startsWith("seguimiento_auto")
      ) {
        return {
          role: "assistant",
          content: `[SEGUIMIENTO AUTOMÁTICO]: ${m.contenido}`,
        };
      }
      return { role: "assistant", content: m.contenido };
    });

    // OBTENER CITAS PRÓXIMAS PARA EVITAR CONFLICTOS
    const { data: citasFuturasData } = await supabase
      .from("citas")
      .select("fecha, hora")
      .gte("fecha", new Date().toISOString().split("T")[0])
      .eq("estado", "pendiente")
      .order("fecha", { ascending: true })
      .limit(20);

    const listaCitas = (citasFuturasData || [])
      .map((c) => `- ${c.fecha} a las ${c.hora}`)
      .join("\n");

    // Inyectar contexto de lo que YA sabemos
    const fechaActualTexto = new Date().toLocaleDateString("es-MX", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "America/Mexico_City",
    });
    // OBTENER SI EL PROSPECTO YA TIENE CITA
    let tieneCitaPendiente = false;
    if (prosExist?.id) {
      const { data: citasPendientesProsp } = await supabase
        .from("citas")
        .select("id")
        .eq("prospecto_id", prosExist.id)
        .eq("estado", "pendiente")
        .limit(1);
      if (citasPendientesProsp && citasPendientesProsp.length > 0)
        tieneCitaPendiente = true;
    }

    // === CTWA: DETECCIÓN DE ANUNCIO ===
    let anuncioDetectado = null;
    let anuncioContexto = '';
    let cursoDelAnuncio = null; // curso ligado al anuncio por el que llegó el prospecto

    if (referralData) {
      // 1. Buscar por source_id exacto
      let { data: anuncioExacto } = await supabase
        .from('anuncios')
        .select('*')
        .eq('meta_ad_id', referralData.source_id)
        .maybeSingle();

      if (anuncioExacto) {
        anuncioDetectado = anuncioExacto;
      } else if (referralData.headline || referralData.body) {
        // 2. Fallback: buscar por palabras clave contra headline/body
        const { data: todosAnuncios } = await supabase.from('anuncios').select('*');
        const textoAnuncio = `${referralData.headline} ${referralData.body}`.toLowerCase();
        for (const a of (todosAnuncios || [])) {
          const claves = a.palabras_clave || [];
          if (claves.some(c => textoAnuncio.includes(c.toLowerCase()))) {
            anuncioDetectado = a;
            break;
          }
        }
      }

      // 3. Guardar anuncio_id en la conversación si lo detectamos
      if (anuncioDetectado) {
        cursoDelAnuncio = anuncioDetectado.curso_relacionado || null;
        console.log(`🎯 [CTWA] Anuncio detectado: "${anuncioDetectado.nombre}" (${anuncioDetectado.id})`);
        await supabase.from('conversaciones')
          .update({ anuncio_id: anuncioDetectado.id })
          .eq('id', convExist.id);

        const esDiagnostico = anuncioDetectado.flujo_campana === 'DIAGNOSTICO';

        anuncioContexto = `
🎯 USUARIO VIENE DE ANUNCIO DE META ADS: "${anuncioDetectado.nombre}"
CURSO DE INTERÉS DETECTADO AUTOMÁTICAMENTE: ${anuncioDetectado.curso_relacionado || 'Sin especificar'}
HEADLINE DEL ANUNCIO QUE VIO: "${referralData.headline}"
${esDiagnostico ? 'FLUJO_CAMPANA: DIAGNOSTICO' : ''}

${!esDiagnostico && anuncioDetectado.saltar_onboarding ? `INSTRUCCIÓN CRÍTICA — SKIP ONBOARDING:
- Este usuario YA vio el anuncio de "${anuncioDetectado.curso_relacionado || 'nuestro curso'}". Sabe de qué se trata.
- NO hagas el perfilamiento completo de edad, nivel, horarios, para quién es.
- NO preguntes "¿a quién va dirigido?" ni "¿qué edad tiene el alumno?" al inicio.
- RESPONDE DIRECTO: saluda brevemente, menciona que viste que le interesó el "${anuncioDetectado.curso_relacionado || 'curso'}" del anuncio, y da los beneficios principales + precio.
- Solo al final pregunta algo específico: "¿Para quién sería? ¿Niño, adulto? ¿Cuántos años tiene?" para personalizar la propuesta.
- Tu primer mensaje debe sentirse como si ya conocieras por qué escriben.` : ''}
`;
      } else {
        console.log(`📢 [CTWA] Referral sin anuncio configurado (source_id: ${referralData.source_id})`);
        anuncioContexto = `
📢 USUARIO VIENE DE UN ANUNCIO DE META ADS.
ANUNCIO: "${referralData.headline || 'Sin título'}"
NOTA: El anuncio no está configurado aún en el ERP, pero el usuario viene con intención directa. Sé conciso y directo al responder.
`;
      }
    }

    // Si NO hay referral pero la conversación ya tiene anuncio_id (mensajes de seguimiento del mismo prospecto)
    if (!referralData && convExist?.anuncio_id) {
      const { data: anuncioConv } = await supabase
        .from('anuncios')
        .select('*')
        .eq('id', convExist.anuncio_id)
        .maybeSingle();
      cursoDelAnuncio = anuncioConv?.curso_relacionado || null;
      if (anuncioConv && anuncioConv.flujo_campana === 'DIAGNOSTICO') {
        anuncioContexto = `FLUJO_CAMPANA: DIAGNOSTICO\n🎯 Este usuario inició desde el anuncio "${anuncioConv.nombre}". Continúa el flujo diagnóstico donde se quedó.`;
        console.log(`🎯 [CTWA-FOLLOWUP] Continuando flujo DIAGNOSTICO para anuncio "${anuncioConv.nombre}"`);
      }
    }

    // Los cursos se cargan antes de las becas: si preguntan por "la promoción" sin decir
    // cuál, hay que ofrecerle también las promociones vigentes
    const { data: cursosDb } = await supabase.from("cursos").select("*");
    const hoyStr = new Date().toISOString().split("T")[0];
    const promosVigentes = (cursosDb || []).filter(
      (c) => c.es_especial && (!c.fecha_fin_vigencia || c.fecha_fin_vigencia >= hoyStr),
    );

    // === BECA POR CONVENIO (flyers de prepas: el alumno escribe "BECA PREPA") ===
    let becaContexto = '';
    let becaActiva = null;
    try {
      const { data: becasDb } = await supabase.from('becas_convenio').select('*').eq('activa', true);
      if (becasDb && becasDb.length > 0) {
        // La del mensaje; si no, la que ya se venía hablando; si no, la de su escuela registrada
        const beca = detectarBeca(texto, becasDb)
          || becasDb.find(b => b.id === convFull?.beca_id)
          || becaDeEscuela(freshPros.escuela, becasDb);
        if (beca) {
          becaActiva = beca;
          becaContexto = construirContextoBeca(beca);
          console.log(`🎓 [BECA] Convenio activo: ${beca.escuela} para ${remitenteId}`);
          if (convFull?.beca_id !== beca.id) {
            await supabase.from('conversaciones').update({ beca_id: beca.id }).eq('id', convExist.id);
          }
          // Guardar la escuela sirve además para la variable {escuela} de las plantillas
          // Solo si el convenio es de una escuela concreta: en la de Primarias la escuela
          // la dice el papá más adelante
          if (prosExist?.id && !freshPros.escuela && beca.escuela_fija !== false) {
            await supabase.from('prospectos').update({ escuela: beca.escuela }).eq('id', prosExist.id);
            freshPros.escuela = beca.escuela;
          }
        } else if (preguntaPorBecaOPromo(texto)) {
          // Dijo "beca" o "la promoción" sin decir cuál: Alex pregunta antes de informar
          becaContexto = construirContextoBecaAmbigua(becasDb, promosVigentes);
          if (becaContexto) console.log(`🎓 [BECA] Pregunta ambigua sobre becas para ${remitenteId}`);
        }
      }
    } catch (eBeca) {
      console.error('Error cargando becas de convenio:', eBeca.message);
    }

    const contextoCrm = `CONTEXTO ACTUAL DEL PROSPECTO:
        Fecha de Hoy: ${fechaActualTexto}
        Nombre Alumno: ${freshPros.nombre_alumno || freshPros.nombre || "Desconocido"}
        Edad: ${freshPros.edad || "Desconocida"}
        Categoría: ${freshPros.categoria_edad || "Desconocida"}
        Nivel: ${freshPros.nivel || "Desconocido"}
        Horario: ${freshPros.horario || "Desconocido"}
        Curso de Interés: ${anuncioDetectado?.curso_relacionado || freshPros.curso_interes || "Desconocido"}
        
        CITAS OCUPADAS (NO AGENDAR AQUÍ):
        ${listaCitas || "No hay citas agendadas aún."}

        IMPORTANTE: Si ya conoces estos datos, NO los preguntes de nuevo. Solo avanza al siguiente paso del flujo.
        
        ${anuncioContexto}
        ${becaContexto}

        ${huboIntervencionHumana ? resumenHandover : ""}
        
        TRANSICIÓN AGENTE-BOT: En el historial verás mensajes marcados como [MENSAJE DEL ASESOR HUMANO]. Esto significa que un asesor humano intervino en la conversación. Debes:
        1. Leer TODOS los mensajes del asesor para entender qué ya se habló y qué se acordó.
        2. NO repetir información que el asesor ya proporcionó.
        3. Continuar la conversación desde donde el asesor la dejó, de forma natural.
        4. Si el asesor ya cerró el tema o agendó algo, simplemente pregunta si hay algo más en lo que puedas ayudar.
        5. Tu primera respuesta tras una transición NUNCA debe ser el mensaje de bienvenida ni reiniciar el perfilamiento.
        
        ${tieneCitaPendiente ? "⚠️ ESTADO ACTUAL: EL PROSPECTO YA TIENE UNA CITA AGENDADA. NO LE OFREZCAS AGENDAR OTRA CITA. SI EL PROSPECTO AGRADECE O DICE OK, SOLO DESPÍDETE AMABLEMENTE Y CIERRA LA CONVERSACIÓN. NO REPITAS EL MENSAJE DE CONFIRMACIÓN DE CITA." : ""}`;


    // OBTENER CURSOS REALES DE LA BASE DE DATOS
    const tablaDinamicaCursos = construirTablaCursos(cursosDb, hoyStr);

    // Obtener configuración del bot (horarios, brechas) y citas existentes para evitar cruces
    let configBot = null;
    let citasExistentes = [];

    const { data: cnf } = await supabase
      .from("configuracion_bot")
      .select("*")
      .eq("id", 1)
      .single();
    if (cnf) configBot = cnf;

    // Consultar citas de los próximos 7 días para que la IA sepa qué está ocupado
    if (citasFuturasData) citasExistentes = citasFuturasData;

    const contextoCrmPlus = `${contextoCrm}\n\n## CITAS OCUPADAS ACTUALMENTE:\n${
      citasExistentes.length > 0
        ? citasExistentes.map((c) => `- ${c.fecha} a las ${c.hora}`).join("\n")
        : "No hay citas agendadas aún, todos los horarios están libres."
    }`;

    let { respuesta, datos, opciones, intencion } = await consultarAlex(
      [
        {
          role: "system",
          content: contextoCrmPlus.replace("{Telefono}", remitenteId),
        },
        ...historialFormat,
      ],
      nombrePerfil,
      plataforma,
      tablaDinamicaCursos,
      configBot,
      // Diagnóstico solo con anuncio de diagnóstico o edad 15-21 ya registrada
      anuncioContexto.includes("FLUJO_CAMPANA: DIAGNOSTICO") ||
        (Number(freshPros.edad) >= 15 && Number(freshPros.edad) <= 21),
    );

    // Si el prospecto escribió otra vez mientras Alex pensaba, esta respuesta ya está vieja:
    // se descarta y el webhook del mensaje nuevo responde a todo junto (evita respuestas dobles)
    const { data: masReciente } = await supabase
      .from("mensajes")
      .select("id_mensaje_meta, tipo")
      .eq("conversacion_id", convExist.id)
      .eq("remitente", "usuario")
      .order("creado_en", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (masReciente && masReciente.id_mensaje_meta !== mensajeId && masReciente.tipo === "texto") {
      console.log(`⏭️ [DEBOUNCE] Llegó un mensaje nuevo mientras Alex respondía ${mensajeId}. Se descarta esta respuesta.`);
      return NextResponse.json({ estado: "reemplazado_por_nuevo" }, { status: 200 });
    }

    // Evitar bucles - comparar con los últimos 2 mensajes del bot
    const mensajesBot = (historialRaw || []).filter(
      (m) => m.remitente === "bot",
    );
    const ultimasRespuestasBot = mensajesBot
      .slice(0, 2)
      .map((m) => m.contenido?.trim());
    const respuestaTrimmed = respuesta?.trim();

    if (
      ultimasRespuestasBot.includes(respuestaTrimmed) &&
      intencion !== "CIERRE_CITA"
    ) {
      console.log(
        `⚠️ Respuesta repetida detectada para ${remitenteId}. Reformulando...`,
      );
      // En vez de ignorar, enviamos un mensaje genérico de avance
      const respuestaAlternativa =
        "¡Gracias por tu respuesta! 😊 ¿Me puedes dar un poco más de detalle para poder ayudarte mejor?";
      const idAlternativa = await guardarMensajeBot({ conversacion_id: convExist.id, contenido: respuestaAlternativa });
      await marcarEnvio(supabase, idAlternativa, await enviarRespuesta(remitenteId, respuestaAlternativa));
      return NextResponse.json({ estado: "reformulado" }, { status: 200 });
    }

    // Guardia: una cifra de dinero que no está en la tabla de cursos es un precio inventado.
    // Mejor transferir a un asesor que enviarla.
    // Las cifras de la beca por convenio también son datos autorizados
    const cifrasInventadas = intencion === "TRANSFER_HUMANO" ? [] : cifrasNoAutorizadas(respuesta, tablaDinamicaCursos + becaContexto);
    if (cifrasInventadas.length > 0) {
      console.warn(`🛡️ [GUARDIA] Alex iba a dar cifras no autorizadas (${cifrasInventadas.join(", ")}) a ${remitenteId}. Se transfiere a asesor.`);
      respuesta = MENSAJE_SIN_DATO;
      opciones = null;
      intencion = "TRANSFER_HUMANO";
      datos = { ...(datos || {}), imagen: null, escalation_reason: `Alex iba a dar una cifra que no está en la tabla de cursos ($${cifrasInventadas.join(", $")}). Respuesta retenida.` };
    }

    console.log(`🤖 AlexIA (${remitenteId}):`, { intencion, datos });

    if (
      intencion === "SPECIFIC_QUESTION_PASS_AGENT" ||
      intencion === "TRANSFER_HUMANO"
    ) {
      console.log(`🚨 Escalamiento a humano para ${remitenteId}`);
      const motivo =
        datos?.escalation_reason ||
        "Usuario solicitó hablar con un asesor o hizo pregunta compleja";
      const categoria = datos?.escalation_category || "pregunta_especifica";
      if (!prosExist) {
        console.log("Creando prospecto de emergencia para escalamiento...");
        const { data: pEmergencia } = await supabase.from("prospectos").insert({
          nombre: nombrePerfil !== "Prospecto" ? nombrePerfil : "Interesado",
          telefono: remitenteId,
          canal: plataforma,
          estado: "Borrador"
        }).select("*").single();
        if (pEmergencia) {
          prosExist = pEmergencia;
          await supabase.from("conversaciones").update({ prospecto_id: pEmergencia.id }).eq("id", convExist.id);
        }
      }

      await escalarAHumano(convExist.id, prosExist?.id, motivo, categoria);

      // Notificar push a todos los asesores
      try {
        await enviarPushAsesores({
          title: '🚨 Prospecto solicita Asesor',
          body: `${prosExist?.nombre_alumno || prosExist?.nombre || nombrePerfil || 'Prospecto'}: ${texto ? texto.substring(0, 100) : 'Solicita atención humana'}`,
          url: `/inbox?id=${convExist.id}`,
          tag: `escalado-${convExist.id}`
        });
      } catch (ePush) {
        console.error("Error enviando push de escalamiento:", ePush.message);
      }

      const msjEscalamiento = respuesta && respuesta.trim().length > 5 
        ? respuesta.trim()
        : "Voy a transferir tu solicitud ahora mismo con uno de nuestros asesores.\n\nRevisará tu caso para darte una respuesta personalizada en unos momentos.\n\nUn asesor se pondrá en contacto contigo a la brevedad por este medio para darte seguimiento puntual. ¡Gracias por tu paciencia!";

      const envioEscalamiento = await enviarRespuesta(remitenteId, msjEscalamiento);
      // Dividir por saltos de línea para simular el envío de varios mensajes
      const partesEscalamiento = msjEscalamiento.split("\n\n");
      for (let i = 0; i < partesEscalamiento.length; i++) {
        const idParte = await guardarMensajeBot({ conversacion_id: convExist.id, contenido: partesEscalamiento[i] });
        await marcarEnvio(supabase, idParte, envioEscalamiento);
      }
      await supabase
        .from("conversaciones")
        .update({
          ultimo_mensaje: partesEscalamiento[partesEscalamiento.length - 1],
        })
        .eq("id", convExist.id);

      // --- NOTIFICACIONES AL ADMINISTRADOR ---
      const adminPhone = process.env.ADMIN_PHONE_NUMBER;
      if (adminPhone) {
        const msgAdminEscalamiento =
          `🚨 *¡SE REQUIERE UN ASESOR HUMANO!* 🚨\n\n` +
          `👤 *Prospecto:* ${prosExist?.nombre_alumno || prosExist?.nombre || nombrePerfil || "Desconocido"}\n` +
          `📞 *Teléfono:* ${remitenteId}\n` +
          `💬 *Motivo:* El usuario ha solicitado ayuda o el bot no pudo responder.\n\n` +
          `🔗 *Ver en Inbox:* https://erp-total-english.vercel.app/inbox`;

        console.log("📢 Notificación WhatsApp Admin desactivada temporalmente");
        // await enviarRespuesta(adminPhone, msgAdminEscalamiento);
      }

      // Notificación por correo con Resend
      try {
        const adminEmail = process.env.ADMIN_EMAIL || "admin@tes.edu";
        console.log("📧 Notificando por email (PAUSADO TEMPORALMENTE):", adminEmail);
        /*
        if (adminEmail) {
          const resEmail = await notificarEscalamientoAdmin({
            adminEmail: adminEmail,
            nombreProspecto:
              prosExist?.nombre_alumno ||
              prosExist?.nombre ||
              nombrePerfil ||
              "Desconocido",
            telefonoProspecto: remitenteId,
            motivo: texto || "escalamiento",
            conversacionId: convExist.id,
          });
          console.log("📧 Resultado de notificación email:", resEmail);
        } else {
          console.warn(
            "⚠️ No se encontró email de administrador para enviar alerta de escalamiento.",
          );
        }
        */
      } catch (e) {
        console.error("❌ Error enviando notificación de correo:", e);
      }

      return NextResponse.json({ estado: "escalado" }, { status: 200 });
    }
    // --------------------------------------------

    // 5. Actualizar CRM o Crear Prospecto si ya hay datos suficientes
    if (datos && Object.keys(datos).length > 0) {
      try {
        // Nombre oficial del curso (para filtrar y agrupar); si Alex no lo detectó, el del anuncio
        const cursoNormalizado = normalizarCurso(datos.curso_interes, cursosDb) || normalizarCurso(cursoDelAnuncio, cursosDb);
        if (!prosExist) {
          // Crear Prospecto solo si tenemos datos mínimos (Edad, Nivel, Horario o Curso)
          if (
            datos.edad ||
            datos.nivel ||
            datos.horario ||
            datos.nombre_alumno ||
            cursoNormalizado
          ) {
            const { data: nuevoP } = await supabase
              .from("prospectos")
              .insert({
                nombre: (nombrePerfil && nombrePerfil !== "Prospecto") ? nombrePerfil : (datos.nombre_alumno || "Interesado"),
                nombre_alumno: datos.nombre_alumno || null,
                telefono: remitenteId,
                edad: datos.edad ? parseInt(datos.edad) : null,
                nivel: datos.nivel || null,
                horario: datos.horario || null,
                curso_interes: cursoNormalizado,
                escuela: datos.escuela || null,
                canal: plataforma,
                estado: "Borrador",
              })
              .select("*")
              .single();

            if (nuevoP) {
              prosExist = nuevoP;
              await supabase
                .from("conversaciones")
                .update({ prospecto_id: nuevoP.id })
                .eq("id", convExist.id);
            }
          }
        } else {
          // Si ya existe, actualizamos el mismo registro para evitar duplicados
          const isInvalidName = (n) =>
            !n ||
            ["...", "desconocido", "n/a", "null", "usuario"].includes(
              String(n).toLowerCase(),
            );
          const updateData = { actualizado_en: new Date().toISOString() };

          if (datos.nombre_alumno && !isInvalidName(datos.nombre_alumno))
            updateData.nombre_alumno = datos.nombre_alumno;
          if (datos.edad) updateData.edad = parseInt(datos.edad);
          if (datos.nivel && !isInvalidName(datos.nivel))
            updateData.nivel = datos.nivel;
          if (datos.horario && !isInvalidName(datos.horario))
            updateData.horario = datos.horario;
          // El curso del anuncio solo rellena si el prospecto aún no tiene uno
          if (normalizarCurso(datos.curso_interes, cursosDb))
            updateData.curso_interes = cursoNormalizado;
          else if (cursoNormalizado && !prosExist.curso_interes)
            updateData.curso_interes = cursoNormalizado;
          if (datos.escuela && !isInvalidName(datos.escuela))
            updateData.escuela = String(datos.escuela).trim();
          if (datos.categoria_edad)
            updateData.categoria_edad = datos.categoria_edad;
          if (datos.lead_score && !isInvalidName(datos.lead_score))
            updateData.lead_score = datos.lead_score;

          if (prosExist.estado === "Borrador" && Object.keys(updateData).length > 1) {
            updateData.estado = "Interesado";
          }

          const { error: crmError } = await supabase
            .from("prospectos")
            .update(updateData)
            .eq("id", prosExist.id);
          if (crmError)
            console.error("Error actualizando prospecto:", crmError.message);
        }
      } catch (errSync) {
        console.error("❌ Error fatal en sync CRM:", errSync.message);
      }
    }

    // 5b. GUARDAR NOMBRE DEL ALUMNO (Forzado durante agendamiento)
    if (prosExist) {
      const isInvalidN = (n) =>
        !n ||
        ["...", "desconocido", "n/a", "null", "usuario", ""].includes(
          String(n).toLowerCase().trim(),
        );

      // 1. Si no tenemos nombre de prospecto (el tutor/titular), usar el de Meta
      if (isInvalidN(prosExist.nombre) && !isInvalidN(nombrePerfil)) {
        await supabase.from("prospectos").update({ nombre: nombrePerfil }).eq("id", prosExist.id);
        prosExist.nombre = nombrePerfil;
      }

      // 2. Extraer nombre del alumno
      let nombreFinal = datos.nombre_alumno;

      // Si la intención es recoger nombre o estamos agendando
      if (isInvalidN(nombreFinal) && (intencion === "SCHEDULING_DATE" || intencion === "RECOGER_NOMBRE")) {
        const textoLimpio = texto.trim();
        if (textoLimpio && textoLimpio.split(/\s+/).length <= 5 && !/\d/.test(textoLimpio) && !textoLimpio.includes("http")) {
          nombreFinal = textoLimpio;
        }
      }

      // Fallback: si el curso es para el usuario y no tenemos nombre_alumno, usar el nombre del prospecto
      if (isInvalidN(nombreFinal) && freshPros.es_para_mi !== "no") {
        nombreFinal = prosExist.nombre_alumno || prosExist.nombre;
      }

      if (nombreFinal && !isInvalidN(nombreFinal)) {
        console.log("📌 Guardando nombre_alumno:", nombreFinal);
        await supabase
          .from("prospectos")
          .update({ nombre_alumno: nombreFinal, nombre: nombreFinal })
          .eq("id", prosExist.id);
        
        await supabase
          .from("conversaciones")
          .update({ nombre_contacto: nombreFinal })
          .eq("id", convExist.id);

        prosExist.nombre_alumno = nombreFinal;
      }
    }

    // 6. Lógica de Citas (Si la intención es CIERRE_CITA)
    if (intencion === "CIERRE_CITA") {
      // Asegurarnos de tener un prospecto vinculado antes de crear la cita
      if (!prosExist) {
        console.log("🔍 [6/10] Prospecto no encontrado en sync previo, intentando recuperación final...");
        const { data: pRecheck } = await supabase.from("prospectos").select("*").eq("telefono", remitenteId).maybeSingle();
        if (pRecheck) {
          prosExist = pRecheck;
        } else {
          // Crear prospecto de emergencia para no perder la cita
          const { data: pEmergencia } = await supabase.from("prospectos").insert({
            nombre: (nombrePerfil && nombrePerfil !== "Prospecto") ? nombrePerfil : (datos.nombre_alumno || "Interesado"),
            nombre_alumno: datos.nombre_alumno || null,
            telefono: remitenteId,
            canal: plataforma,
            estado: "nuevo"
          }).select("*").single();
          if (pEmergencia) prosExist = pEmergencia;
        }
      }

      if (prosExist) {
        const { data: citasExistentes } = await supabase
          .from("citas")
          .select("id, fecha, hora")
          .eq("prospecto_id", prosExist.id)
          .eq("estado", "pendiente")
          .order("creado_en", { ascending: false })
          .limit(1);

        const citaExistente = citasExistentes && citasExistentes.length > 0 ? citasExistentes[0] : null;

        let fCitaStr = datos.fecha_cita;
        const regexFecha = /^\d{4}-\d{2}-\d{2}$/;
        if (!fCitaStr || !regexFecha.test(fCitaStr)) {
          const diaDefecto = new Date();
          diaDefecto.setDate(diaDefecto.getDate() + 1);
          fCitaStr = diaDefecto.toISOString().split("T")[0];
        }

        if (!citaExistente) {
          const nombreParaCita = datos.nombre_alumno || prosExist.nombre_alumno || prosExist.nombre || nombrePerfil || "Prospecto";
          const insertCita = {
            prospecto_id: prosExist.id,
            fecha: fCitaStr,
            hora: datos.hora_cita || "16:00",
            tipo: "Inscripción / Sesión Informativa",
            estado: "pendiente"
          };
          console.log("📅 Creando cita oficial:", insertCita);
          const { error: insErr } = await supabase.from("citas").insert(insertCita);
        if (insErr) {
          console.error("❌ Error insertando cita:", insErr.message);
        } else {
          await supabase
            .from("prospectos")
            .update({ estado: "agendado", lead_score: "CALIENTE" })
          }
        } else {
          if (datos.fecha_cita || datos.hora_cita) {
          const updateCita = {
            fecha:
              datos.fecha_cita && regexFecha.test(datos.fecha_cita)
                ? datos.fecha_cita
                : citaExistente.fecha,
            hora: datos.hora_cita || citaExistente.hora,
          };
          console.log("📅 Actualizando cita existente:", updateCita);
          await supabase
            .from("citas")
            .update(updateCita)
            .eq("id", citaExistente.id);
          await supabase
            .from("prospectos")
            .update({ lead_score: "CALIENTE" })
            .eq("id", prosExist.id);
        }
      }
    }

      // --- NOTIFICACIÓN AL ADMINISTRADOR ---
      const adminPhone = process.env.ADMIN_PHONE_NUMBER;
      if (adminPhone) {
        const nombreFinal =
          prosExist.nombre_alumno ||
          datos.nombre_alumno ||
          prosExist.nombre ||
          nombrePerfil ||
          "Alumno";
        const cursoFinal =
          prosExist.curso_interes || datos.curso_interes || "Por definir";
        const nivelFinal = prosExist.nivel || datos.nivel || "No especificado";

        const msgAdmin =
          `🏫 *¡NUEVA CITA AGENDADA EN TES!* 🏫\n\n` +
          `👤 *Alumno:* ${nombreFinal}\n` +
          `📅 *Fecha:* ${fCitaStr}\n` +
          `⏰ *Hora:* ${datos.hora_cita || "16:00"}\n` +
          `📚 *Curso:* ${cursoFinal}\n` +
          `📊 *Nivel:* ${nivelFinal}\n\n` +
          `🔗 *Ver en Citas:* https://erp-total-english.vercel.app/citas`;

        console.log("📢 Notificación WhatsApp Admin desactivada temporalmente");
        // await enviarRespuesta(adminPhone, msgAdmin);

        // Notificación por Email (Modo Seguro para Resend)
        try {
          const emailAdmin = process.env.ADMIN_EMAIL || "admin@tes.edu";
          console.log("📧 Notificando cita por email a (PAUSADO TEMPORALMENTE):", emailAdmin);
          /*
          await notificarCitaAdmin({
            adminEmail: emailAdmin,
            nombreAlumno: nombreFinal,
            fecha: fCitaStr,
            hora: datos.hora_cita || "16:00",
            curso: cursoFinal,
            nivel: nivelFinal,
          });
          */
        } catch (eMailErr) {
          console.error("❌ Error enviando email de cita:", eMailErr);
        }
      }
    }

    // 6b. Avanzar la etapa del embudo según lo que pasó (nunca la regresa)
    if (prosExist?.id) {
      try {
        const { data: pEtapa } = await supabase.from("prospectos").select("etapa_funnel, edad, nivel, lead_score").eq("id", prosExist.id).maybeSingle();
        const sugerida = etapaSugerida({ intencion, prospecto: pEtapa || prosExist, citaAgendada: intencion === "CIERRE_CITA" });
        const nueva = etapaAAvanzar(pEtapa?.etapa_funnel, sugerida);
        if (nueva) {
          await supabase.from("prospectos").update({ etapa_funnel: nueva }).eq("id", prosExist.id);
          console.log(`📈 [ETAPA] ${remitenteId}: ${pEtapa?.etapa_funnel || "1. Prospecto nuevo"} → ${nueva}`);
        }
      } catch (eEtapa) {
        console.error("Error actualizando etapa:", eEtapa.message);
      }
    }

    // 7. Enviar a Meta con Pausas y Simulación de Escritura
    let imagenUrl = null;
    if (datos && datos.imagen && datos.imagen !== "null") {
      if (datos.imagen.startsWith("http")) {
        imagenUrl = datos.imagen;
      } else if (datos.imagen.match(/^\d+_[a-z0-9]+\.(jpg|jpeg|png|webp)$/i)) {
        // Es una imagen subida a Supabase (ej: 1777318424424_u3oqz.jpeg) pero guardada sin URL completa
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://hngcvuoyfkkrqdazbivv.supabase.co"; // fallback seguro si es necesario
        imagenUrl = `${supabaseUrl}/storage/v1/object/public/recursos/${datos.imagen}`;
      } else {
        // Dominio de producción - Imágenes estáticas (ej: CHILDREN.jpg)
        const origin = process.env.NEXT_PUBLIC_BASE_URL || "https://erp-total-english.vercel.app";
        imagenUrl = `${origin}/cursos/${datos.imagen.replace(/^\//, '')}`;
      }
      console.log("🖼️ Imagen URL construida:", imagenUrl);
    }

    // Preparar opciones (sanitizar)
    let opcionesLimpias =
      opciones && Array.isArray(opciones) && opciones.length > 0
        ? opciones
            // WhatsApp corta los botones a 20 caracteres: recortarlos aquí deja el mismo
            // texto en el chat, en el inbox y en el botón
            .map((o) => o.replace(/["\[\]]/g, "").trim().substring(0, 20).trim())
            .filter((o) => o !== "" && !o.toLowerCase().includes("opcional"))
        : null;

    // 8. PREPARAR IMAGEN (Solo en recomendación de curso)
    let imgUrl = null;
    let respuestaLimpia = respuesta;
    if (respuestaLimpia) {
      respuestaLimpia = respuestaLimpia.replace(/\\n/g, '\n');
      // Limpiar texto residual de opciones/botones que la IA pueda haber incluido
      respuestaLimpia = respuestaLimpia.replace(/\*?\(?JSON opciones:.*?\)\*?/gi, '');
      respuestaLimpia = respuestaLimpia.replace(/¿Qué prefieres\??\s*👇?\s*$/gm, '');
      respuestaLimpia = respuestaLimpia.replace(/\n\n+$/g, '');
      respuestaLimpia = respuestaLimpia.trim();

      const revisada = quitarOfertasFueraDeEdad(respuestaLimpia, opcionesLimpias, cursosDb, [datos?.edad, freshPros.edad]);
      if (revisada.quitadas.length > 0) {
        console.log(`✂️ [OFERTA] Se quitó la oferta de ${revisada.quitadas.join(', ')}: la edad no entra en su rango.`);
        respuestaLimpia = revisada.texto;
        opcionesLimpias = revisada.opciones?.length ? revisada.opciones : null;
      }
    }
    try {
      if (
        intencion === "COURSE_RECOMMENDED" &&
        datos?.imagen &&
        datos.imagen !== "null" &&
        datos.imagen !== "..." &&
        datos.imagen !== "Desconocido"
      ) {
        imgUrl = imagenUrl;
      }

      // La beca manda su propia imagen (p. ej. la tabla de precios del convenio)
      if (!imgUrl && becaActiva) {
        const imagenBeca = imagenParaRespuesta(becaActiva, respuestaLimpia, intencion);
        if (imagenBeca) {
          imgUrl = imagenBeca.startsWith("http")
            ? imagenBeca
            : `${process.env.NEXT_PUBLIC_BASE_URL || "https://erp-total-english.vercel.app"}/${imagenBeca.replace(/^\//, "")}`;
          console.log(`🖼️ [BECA] Se adjunta la imagen de ${becaActiva.escuela}`);
        }
      }
    } catch (imgErr) {
      console.error("❌ Error preparando imagen:", imgErr.message);
    }

    // 8. ENVIAR TEXTO E IMAGEN (Lógica agrupada)
    console.log("📤 [8/10] Enviando respuesta — plataforma:", plataforma, "| tieneImagen:", !!imgUrl, "| respuesta:", respuesta?.substring(0, 80));
    try {
      if (imgUrl) {
        console.log("🖼️ [8/10] FLUJO CON IMAGEN — URL:", imgUrl);
        // LÓGICA CON IMAGEN: Enviar recomendación como pie de foto (caption)
        const partesRespuesta = respuestaLimpia
          .split("\n\n")
          .filter((p) => p.trim() !== "");

        let textoIntro = "";
        let textoCaption = "";
        let textoCierre = "";

        // Caso 3 partes: Intro (Permíteme...) | Caption (Imagen) | Cierre (Pregunta final)
        if (
          partesRespuesta.length >= 3 &&
          (partesRespuesta[0].toLowerCase().includes("momento") || 
           partesRespuesta[0].toLowerCase().includes("permíteme"))
        ) {
          textoIntro = partesRespuesta[0];
          textoCaption = partesRespuesta[1];
          textoCierre = partesRespuesta.slice(2).join("\n\n");
        } 
        // Caso 2 partes: Intro | Caption
        else if (
          partesRespuesta.length > 0 &&
          (partesRespuesta[0].toLowerCase().includes("momento") || 
           partesRespuesta[0].toLowerCase().includes("permíteme"))
        ) {
          textoIntro = partesRespuesta[0];
          textoCaption = partesRespuesta.slice(1).join("\n\n");
        } else {
          textoCaption = respuestaLimpia;
        }

        // Enviar "Un momento..." como texto separado si existe
        if (textoIntro) {
          // Guardar en DB primero
          const idIntro = await guardarMensajeBot({ conversacion_id: convExist.id, contenido: textoIntro });
          // Luego enviar por Meta
          try {
            await marcarEscribiendoWrapper(remitenteId);
            await sleep(1500);
            const introOk = await enviarRespuesta(remitenteId, textoIntro);
            await marcarEnvio(supabase, idIntro, introOk);
            console.log("📤 [8/10] Intro enviada:", introOk ? "OK" : "FALLÓ");
          } catch (e) {
            console.error("❌ [8/10] Error enviando intro:", e.message);
          }
        }

        if (imgUrl) {
          // 1. Guardar imagen en DB (sin texto, mensaje independiente)
          const idImagen = await guardarMensajeBot({
            conversacion_id: convExist.id,
            contenido: "[Imagen del programa]",
            tipo: "imagen",
            url_archivo: imgUrl,
          });
          // Enviar imagen por Meta (SIN caption)
          try {
            await marcarEscribiendoWrapper(remitenteId);
            await sleep(1500);
            const imgOk = await enviarRespuesta(remitenteId, null, imgUrl);
            await marcarEnvio(supabase, idImagen, imgOk);
            console.log("🖼️ [8/10] Imagen enviada por Meta (separada):", imgOk ? "OK" : "FALLÓ");
          } catch (e) {
            console.error("❌ [8/10] Error enviando imagen:", e.message);
          }
        }

        if (textoCaption) {
          // 2. Guardar texto en DB (después de la imagen)
          const idCaption = await guardarMensajeBot({ conversacion_id: convExist.id, contenido: textoCaption });
          // Enviar texto por Meta (separado de la imagen)
          try {
            await marcarEscribiendoWrapper(remitenteId);
            await sleep(2000);
            const txtOk = await enviarRespuesta(remitenteId, textoCaption);
            await marcarEnvio(supabase, idCaption, txtOk);
            console.log("📤 [8/10] Texto descriptivo enviado:", txtOk ? "OK" : "FALLÓ");
          } catch (e) {
            console.error("❌ [8/10] Error enviando texto:", e.message);
          }
        }

        // Si hay texto de cierre (opcional, si se separó en 3 partes), se envía al final
        if (typeof textoCierre === 'string' && textoCierre.trim()) {
          try {
            const idCierre = await guardarMensajeBot({ conversacion_id: convExist.id, contenido: textoCierre.trim() });
            await sleep(1500);
            await marcarEnvio(supabase, idCierre, await enviarRespuesta(remitenteId, textoCierre));
          } catch (e) {
            console.error("❌ [8/10] Error enviando cierre:", e.message);
          }
        }

        // Enviar botones después de la imagen+texto (si hay opciones)
        if (opcionesLimpias) {
          try {
            const idOpciones = await guardarMensajeBot({ conversacion_id: convExist.id, contenido: opcionesLimpias.map(o => "• " + o).join("\n") });
            await sleep(1000);
            await marcarEnvio(supabase, idOpciones, await enviarRespuesta(remitenteId, "Elige una opción:", null, opcionesLimpias));
          } catch (e) {
            console.error("❌ [8/10] Error enviando opciones:", e.message);
          }
        }
      } else {
        // LÓGICA DE ENVÍO (Basada en la petición del usuario: separar lugar de preguntas)
        const partesRespuesta = respuestaLimpia
          .split("\n\n")
          .filter((p) => p.trim() !== "");
        
        let ultimaRespuesta = "";
        for (let i = 0; i < partesRespuesta.length; i++) {
          const burbuja = partesRespuesta[i].trim();
          if (!burbuja) continue;

          // Guardar en DB
          const idBurbuja = await guardarMensajeBot({ conversacion_id: convExist.id, contenido: burbuja });
          ultimaRespuesta = burbuja;

          // Enviar por Meta
          await marcarEscribiendoWrapper(remitenteId);
          const delay = Math.min(Math.max(burbuja.length * 10, 800), 2500);
          await sleep(delay);

          const esUltima = i === partesRespuesta.length - 1;
          const envioBurbuja = esUltima && opcionesLimpias
            ? await enviarRespuesta(remitenteId, burbuja, null, opcionesLimpias)
            : await enviarRespuesta(remitenteId, burbuja);
          await marcarEnvio(supabase, idBurbuja, envioBurbuja);
        }

        // Actualizar conversación
        await supabase
          .from("conversaciones")
          .update({ ultimo_mensaje: ultimaRespuesta.substring(0, 200) })
          .eq("id", convExist.id);
      }
    } catch (txtErr) {
      console.error("❌ [8/10] Error en el flujo de mensajes:", txtErr.message, txtErr.stack);
    }

    // Actualizar ultimo_mensaje final (para flujos con imagen)
    if (imgUrl) {
      await supabase
        .from("conversaciones")
        .update({ ultimo_mensaje: respuestaLimpia.substring(0, 200) })
        .eq("id", convExist.id);
    }
    return NextResponse.json({ estado: "procesado" }, { status: 200 });
    
    } finally {
      // SIEMPRE liberar el lock al terminar (éxito, pausa humano, o aborto)
      await releaseLock(convExist.id);
    }
  } catch (error) {
    console.error("❌ [FATAL] Error Webhook:", error.message);
    console.error("❌ [FATAL] Stack:", error.stack);
    return NextResponse.json({ error: "Error interno" }, { status: 200 });
  }
}




// ¿El echo corresponde a un mensaje que mandó esta app (bot o CRM)?
// Messenger informa la app que lo envió; en Instagram se busca su id entre los mensajes ya guardados,
// dando unos segundos porque el echo puede llegar antes de que el bot termine de guardarlo.
// Si Meta devolvió el id en otro formato, se reconoce por el mismo texto enviado hace menos de 2 minutos.
async function esEchoPropio(mid, appId, { plataforma, remitenteId, texto } = {}) {
  if (appId && process.env.META_APP_ID && appId === String(process.env.META_APP_ID)) return true;
  if (!mid) return false;

  let conversacionId = null;
  if (texto && remitenteId) {
    const { data: conv } = await supabase.from("conversaciones").select("id")
      .eq("id_plataforma", remitenteId).eq("plataforma", plataforma).limit(1).maybeSingle();
    conversacionId = conv?.id || null;
  }

  for (let intento = 0; intento < 4; intento++) {
    const { data } = await supabase.from("mensajes").select("id").eq("id_mensaje_meta", mid).limit(1).maybeSingle();
    if (data) return true;
    if (conversacionId) {
      const haceDosMinutos = new Date(Date.now() - 2 * 60 * 1000).toISOString();
      const { data: mismoTexto } = await supabase.from("mensajes").select("id")
        .eq("conversacion_id", conversacionId).in("remitente", ["bot", "agente"])
        .eq("contenido", texto).gte("creado_en", haceDosMinutos).limit(1).maybeSingle();
      if (mismoTexto) return true;
    }
    await sleep(1500);
  }
  return false;
}

async function obtenerNombrePerfilMeta(id, plataforma) {
  try {
    if (!id || id.length < 5) return "Prospecto";
    if (plataforma === "instagram") {
      let perfil;
      try {
        perfil = await obtenerPerfilInstagram(id);
      } catch {
        // Algunas cuentas no comparten el usuario: se intenta solo con el nombre
        perfil = await obtenerPerfilInstagram(id, "name");
      }
      const name = perfil?.name;
      const username = perfil?.username;
      if (name && username && name.toLowerCase() !== username.toLowerCase()) return `${name} (@${username})`;
      if (username) return `@${username}`;
      if (name) return name;
      return "Prospecto";
    }

    const token = process.env.META_PAGE_TOKEN;
    if (!token) return "Prospecto";
    const campos = plataforma === "messenger" ? "first_name,last_name" : "name,username";
    const url = `https://graph.facebook.com/v20.0/${id}?fields=${campos}&access_token=${token}`;

    try {
      const res = await axios.get(url);
      if (res.data) {
        if (plataforma === "messenger") {
          return `${res.data.first_name || ""} ${res.data.last_name || ""}`.trim() || "Prospecto";
        } else {
          const name = res.data.name;
          const username = res.data.username;
          if (name && username && name.toLowerCase() !== username.toLowerCase()) {
             return `${name} (@${username})`;
          } else if (username) {
             return `@${username}`;
          } else if (name) {
             return name;
          }
        }
      }
    } catch (e1) {
      // Fallback para Instagram si falla con username
      if (plataforma === "instagram") {
        const urlFallback = `https://graph.facebook.com/v20.0/${id}?fields=name&access_token=${token}`;
        const resFallback = await axios.get(urlFallback);
        if (resFallback.data?.name) return resFallback.data.name;
      } else {
        throw e1;
      }
    }
  } catch (e) {
    // Si sigue fallando, simplemente retornamos Prospecto y no hacemos ruido
    const errMsg = e.response?.data?.error?.message || e.message;
    if (!errMsg.includes('IGSID not found')) {
      console.warn(`⚠️ Aviso: No se pudo obtener perfil de Meta para ${id} (${plataforma}):`, errMsg);
    }
  }
  return "Prospecto";
}

async function marcarEscribiendoMetaAPI(to, plataforma, receptorOriginal = "me") {
  try {
    if (plataforma === "whatsapp") {
      const token = process.env.META_WHATSAPP_TOKEN;
      const phoneId = process.env.META_PHONE_NUMBER_ID;
      const url = `https://graph.facebook.com/v20.0/${phoneId}/messages`;
      if (!token || !phoneId) return;
      await axios.post(
        url,
        { messaging_product: "whatsapp", recipient_type: "individual", to: to, sender_action: "typing_on" },
        { headers: { Authorization: `Bearer ${token}` } }
      );
    } else if (plataforma === "messenger") {
      const token = process.env.META_PAGE_TOKEN;
      const url = `https://graph.facebook.com/v20.0/me/messages`;
      if (!token) return;
      await axios.post(
        url,
        { recipient: { id: to }, sender_action: "typing_on" },
        { params: { access_token: token } }
      );
    } else if (plataforma === "instagram") {
      // Desactivamos typing_on para Instagram temporalmente para evitar error de scope
      return;
    }
  } catch (e) {
    console.error("❌ Error marcarEscribiendoMetaAPI:", e.response?.data?.error?.message || e.message);
  }
}

async function enviarMensajeMessenger(to, mensaje, imagen, opciones, receptorOriginal) {
  try {
    const token = process.env.META_PAGE_TOKEN;
    const url = `https://graph.facebook.com/v20.0/me/messages`;
    
    console.log(`🚀 [PRE-SEND MS] Sender (Pagina): ${receptorOriginal} | Recipient: ${to} | Endpoint: ${url} | Token: ${token ? token.substring(0, 15) + '...' : 'MISSING'}`);

    let payload = { 
      recipient: { id: String(to) }, 
      messaging_type: "RESPONSE",
      message: {} 
    };

    if (imagen) {
      payload.message.attachment = {
        type: "image",
        payload: { url: imagen, is_reusable: true }
      };
      if (mensaje) {
          await axios.post(url, payload, { params: { access_token: token } });
          payload.message = { text: mensaje };
          delete payload.message.attachment;
      }
    } else if (opciones && opciones.length > 0) {
      payload.message = {
        text: (mensaje || "¿Qué prefieres?").substring(0, 1000),
        quick_replies: opciones.slice(0, 13).map((opt) => ({
          content_type: "text",
          title: opt.substring(0, 20),
          payload: opt.substring(0, 1000)
        }))
      };
    } else {
      payload.message = { text: mensaje };
    }

    const res = await axios.post(url, payload, { params: { access_token: token } });
    console.log(`✅ Mensaje de Meta enviado con éxito a ${to} en messenger`);
    return res.data?.message_id || true;
  } catch (error) {
    console.error(`❌ ERROR META API (messenger) al enviar a ${to}:`, JSON.stringify(error.response?.data || error.message, null, 2));
    return false;
  }
}

async function enviarMensajeInstagram(to, mensaje, imagen, receptorOriginal) {
  try {
    console.log(`🚀 [PRE-SEND IG] Cuenta: ${receptorOriginal} | Recipient: ${to}`);

    let respuesta;
    if (imagen) {
      respuesta = await enviarInstagram(to, { attachment: { type: "image", payload: { url: imagen } } });
      if (mensaje) respuesta = await enviarInstagram(to, { text: mensaje });
    } else {
      respuesta = await enviarInstagram(to, { text: mensaje });
    }

    console.log(`✅ Mensaje de Meta enviado con éxito a ${to} en instagram`);
    // Devuelve el id del mensaje para reconocer su echo y no confundirlo con un asesor
    return respuesta?.message_id || true;
  } catch (error) {
    console.error(`❌ ERROR META API (instagram) al enviar a ${to}:`, JSON.stringify(error.response?.data || error.message, null, 2));
    return false;
  }
}

async function enviarMensajeMetaAPI(to, mensaje, imagen = null, opciones = null, plataforma = "whatsapp", receptorOriginal = "me") {
  if (plataforma === "whatsapp") {
    try {
      const token = process.env.META_WHATSAPP_TOKEN;
      const phoneId = process.env.META_PHONE_NUMBER_ID;
      const url = `https://graph.facebook.com/v20.0/${phoneId}/messages`;
      let payload = { messaging_product: "whatsapp", to: to };
      
      if (imagen) {
        payload.type = "image";
        payload.image = { link: imagen, caption: mensaje || undefined };
      } else if (opciones && opciones.length > 0) {
        payload.type = "interactive";
        payload.interactive = {
          type: "button",
          body: { text: (mensaje || "¿Qué prefieres?").substring(0, 1024) },
          action: {
            buttons: opciones.slice(0, 3).map((opt, i) => ({
              type: "reply",
              reply: { id: `btn_${i}`, title: opt.substring(0, 20) },
            })),
          },
        };
      } else {
        payload.type = "text";
        payload.text = { body: mensaje };
      }

      const res = await axios.post(url, payload, { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
      // Devuelve el wamid (truthy) para cruzarlo después con los estados de entrega
      return res.data?.messages?.[0]?.id || true;
    } catch (e) {
      console.error(`❌ ERROR META API (whatsapp) al enviar a ${to}:`, e.response?.data?.error?.message || e.message);
      return false;
    }
  } else if (plataforma === "messenger") {
    return await enviarMensajeMessenger(to, mensaje, imagen, opciones, receptorOriginal);
  } else if (plataforma === "instagram") {
    return await enviarMensajeInstagram(to, mensaje, imagen, receptorOriginal);
  }
}
