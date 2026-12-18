import express from 'express';
import multer from 'multer';
import path from 'path';
import { db } from './db.js';
import { normalizePhone, sendDirect, subirMedia, listarPlantillasGeneradas, isWhatsAppConfigured } from './whatsapp.js';
import { normalizarVideoWhatsApp, MAX_VIDEO_BYTES } from './video.js';
import { decidirCobro, cobrarEnvio } from './campanas.js';
import { esClienteIndependiente } from './creditos.js';
import { cuotaRestante } from './planes.js';

/**
 * DIRECT SEND (beta) — mensajes utility y authentication sin plantilla
 * propia. Se manda un text/interactive normal con `category` y Meta
 * empareja una plantilla existente o genera una nueva por su cuenta.
 * Doc: developers.facebook.com/documentation/business-messaging/whatsapp/direct-send
 *
 * Acceso: el admin siempre; cualquier otro cliente solo si el admin le
 * activó `clientes.direct_send_habilitado`.
 *
 * Formatos soportados en esta versión:
 *  - utility:  texto · botones de respuesta (1-10) · un botón de enlace (cta_url),
 *              con encabezado (texto/imagen/video/documento) y pie opcionales.
 *  - authentication: texto (Meta infiere el código) · botón OTP
 *              (copy_code / one_tap / zero_tap).
 * Los botones mixtos (enlace + respuesta) y dos enlaces no van todavía:
 * Meta no publica la forma exacta del payload para esos casos.
 */

export const LIMITES = {
  cuerpo: 1024,
  encabezado: 60,
  pie: 60,
  boton: 20,
  botonesRespuesta: 10,
  textoOtp: 25,
  telefonos: 50,
  nombrePlantilla: 512,
};

const TIPOS_ENCABEZADO_MEDIA = ['image', 'video', 'document'];
const TIPOS_OTP = ['copy_code', 'one_tap', 'zero_tap'];

const EXT_POR_TIPO = {
  image: ['.jpg', '.jpeg', '.png'],
  video: ['.mp4', '.3gp', '.3gpp'],
  document: ['.pdf'],
};

function texto(v) {
  return v == null ? '' : String(v).trim();
}

function escaparRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Valida lo que manda el formulario y devuelve `{ datos }` normalizado o
 * `{ error }` (en español neutro, listo para mostrar). Puro: no toca la
 * base ni Meta, para poder probarlo aislado.
 */
export function validarDirectSend(entrada = {}) {
  const categoria = texto(entrada.categoria).toLowerCase();
  if (!['utility', 'authentication'].includes(categoria)) {
    return { error: 'Elige la categoría: Utility o Authentication.' };
  }
  const esAuth = categoria === 'authentication';

  const tipo = texto(entrada.tipo).toLowerCase();
  const tiposValidos = esAuth ? ['texto', 'otp'] : ['texto', 'botones', 'cta'];
  if (!tiposValidos.includes(tipo)) {
    return { error: esAuth ? 'En Authentication el mensaje es de texto o con botón de código (OTP).' : 'Elige el tipo de mensaje: texto, botones de respuesta o botón de enlace.' };
  }

  const cuerpo = texto(entrada.cuerpo);
  if (!cuerpo) return { error: 'Escribe el texto del mensaje.' };
  if (cuerpo.length > LIMITES.cuerpo) return { error: `El texto del mensaje no puede pasar de ${LIMITES.cuerpo} caracteres (tiene ${cuerpo.length}).` };

  // Encabezado y pie: solo en mensajes interactivos de utility.
  const encTipo = texto(entrada.encabezado?.tipo).toLowerCase() || 'ninguno';
  const encTexto = texto(entrada.encabezado?.texto);
  const pie = texto(entrada.pie);
  const admiteEncabezado = !esAuth && tipo !== 'texto';
  if (encTipo !== 'ninguno') {
    if (!admiteEncabezado) {
      return { error: esAuth ? 'Los mensajes de Authentication no llevan encabezado.' : 'Para poner encabezado elige "Botones de respuesta" o "Botón de enlace".' };
    }
    if (encTipo === 'texto') {
      if (!encTexto) return { error: 'Escribe el texto del encabezado o quítalo.' };
      if (encTexto.length > LIMITES.encabezado) return { error: `El encabezado no puede pasar de ${LIMITES.encabezado} caracteres.` };
    } else if (!TIPOS_ENCABEZADO_MEDIA.includes(encTipo)) {
      return { error: 'Tipo de encabezado no válido.' };
    }
  }
  if (pie) {
    if (!admiteEncabezado) return { error: esAuth ? 'Los mensajes de Authentication no llevan pie.' : 'Para poner pie elige "Botones de respuesta" o "Botón de enlace".' };
    if (pie.length > LIMITES.pie) return { error: `El pie no puede pasar de ${LIMITES.pie} caracteres.` };
  }

  const datos = {
    categoria,
    tipo,
    cuerpo,
    encabezado: encTipo === 'ninguno' ? null : { tipo: encTipo, texto: encTipo === 'texto' ? encTexto : null },
    pie: pie || null,
    botones: null,
    cta: null,
    otp: null,
    nombrePlantilla: null,
    ttlSegundos: null,
  };

  if (tipo === 'botones') {
    const botones = Array.isArray(entrada.botones) ? entrada.botones.map((b) => texto(b?.titulo ?? b)).filter(Boolean) : [];
    if (botones.length === 0) return { error: 'Agrega al menos un botón de respuesta.' };
    if (botones.length > LIMITES.botonesRespuesta) return { error: `Máximo ${LIMITES.botonesRespuesta} botones de respuesta.` };
    for (const t of botones) {
      if (t.length > LIMITES.boton) return { error: `El botón "${t}" pasa de ${LIMITES.boton} caracteres.` };
    }
    if (new Set(botones.map((t) => t.toLowerCase())).size !== botones.length) return { error: 'Los botones no pueden repetir el mismo texto.' };
    datos.botones = botones.map((titulo, i) => ({ id: `ds_${i + 1}`, titulo }));
  }

  if (tipo === 'cta') {
    const ctaTexto = texto(entrada.cta?.texto);
    const url = texto(entrada.cta?.url);
    if (!ctaTexto) return { error: 'Escribe el texto del botón de enlace.' };
    if (ctaTexto.length > LIMITES.boton) return { error: `El texto del botón de enlace no puede pasar de ${LIMITES.boton} caracteres.` };
    let urlValida = false;
    try {
      const u = new URL(url);
      urlValida = u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
      urlValida = false;
    }
    if (!urlValida) return { error: 'El enlace del botón debe ser una URL completa (https://...).' };
    datos.cta = { texto: ctaTexto, url };
  }

  if (tipo === 'otp') {
    const o = entrada.otp || {};
    const codigo = texto(o.codigo);
    const otpTipo = texto(o.tipo).toLowerCase() || 'copy_code';
    if (!TIPOS_OTP.includes(otpTipo)) return { error: 'Tipo de código no válido (copy_code, one_tap o zero_tap).' };
    if (!/^[A-Za-z0-9]{4,10}$/.test(codigo)) return { error: 'El código debe tener de 4 a 10 letras o números, sin espacios.' };
    if (!new RegExp(`(^|[^A-Za-z0-9])${escaparRegex(codigo)}([^A-Za-z0-9]|$)`).test(cuerpo)) {
      return { error: `El texto del mensaje debe incluir el código ${codigo} tal cual (separado del resto del texto).` };
    }
    const otp = { code: codigo, otp_type: otpTipo };

    const textoBoton = texto(o.texto_boton);
    if (textoBoton) {
      if (textoBoton.length > LIMITES.textoOtp) return { error: `El texto del botón de código no puede pasar de ${LIMITES.textoOtp} caracteres.` };
      otp.text = textoBoton;
    }
    const autofill = texto(o.autofill_texto);
    if (autofill) {
      if (otpTipo === 'copy_code') return { error: 'El texto de autocompletar solo aplica a one_tap y zero_tap.' };
      if (autofill.length > LIMITES.textoOtp) return { error: `El texto de autocompletar no puede pasar de ${LIMITES.textoOtp} caracteres.` };
      otp.autofill_text = autofill;
    }
    if (o.expira_min != null && o.expira_min !== '') {
      const min = Number(o.expira_min);
      if (!Number.isInteger(min) || min < 1 || min > 90) return { error: 'La expiración del código va de 1 a 90 minutos.' };
      otp.code_expiration_minutes = min;
    }
    if (otpTipo === 'copy_code') {
      // Meta rechaza supported_apps y zero_tap_terms_accepted en copy_code.
    } else {
      const apps = Array.isArray(o.apps) ? o.apps.filter((a) => texto(a?.package_name) || texto(a?.signature_hash)) : [];
      if (apps.length < 1 || apps.length > 5) return { error: 'Para one_tap y zero_tap agrega de 1 a 5 apps Android (paquete y hash de firma).' };
      for (const a of apps) {
        if (!texto(a.package_name)) return { error: 'Falta el nombre de paquete de una app Android.' };
        if (texto(a.signature_hash).length !== 11) return { error: 'El hash de firma de cada app debe tener exactamente 11 caracteres.' };
      }
      otp.supported_apps = apps.map((a) => ({ package_name: texto(a.package_name), signature_hash: texto(a.signature_hash) }));
      if (otpTipo === 'zero_tap') {
        if (o.acepta_zero_tap !== true) return { error: 'Para zero_tap debes aceptar los términos de entrega automática del código.' };
        otp.zero_tap_terms_accepted = true;
      }
    }
    datos.otp = otp;
  }

  const nombrePlantilla = texto(entrada.nombre_plantilla);
  if (nombrePlantilla) {
    if (esAuth) return { error: 'El nombre de plantilla propio solo se puede usar en Utility.' };
    if (!/^[a-z0-9_]+$/.test(nombrePlantilla)) return { error: 'El nombre de plantilla solo admite minúsculas, números y guion bajo (_).' };
    if (nombrePlantilla.length > LIMITES.nombrePlantilla) return { error: `El nombre de plantilla no puede pasar de ${LIMITES.nombrePlantilla} caracteres.` };
    datos.nombrePlantilla = nombrePlantilla;
  }

  if (entrada.ttl_segundos != null && entrada.ttl_segundos !== '') {
    const ttl = Number(entrada.ttl_segundos);
    const max = esAuth ? 900 : 43200;
    if (!Number.isInteger(ttl) || ttl < 30 || ttl > max) {
      return { error: `La vigencia del mensaje va de 30 a ${max} segundos en ${esAuth ? 'Authentication' : 'Utility'}.` };
    }
    datos.ttlSegundos = ttl;
  }

  return { datos };
}

/** Teléfonos (array o texto separado por comas/saltos) → únicos y normalizados. */
export function normalizarTelefonos(entrada) {
  const crudos = Array.isArray(entrada) ? entrada : String(entrada || '').split(/[\n,;]+/);
  const validos = [];
  const invalidos = [];
  for (const crudo of crudos) {
    const limpio = texto(crudo);
    if (!limpio) continue;
    const tel = normalizePhone(limpio);
    if (tel) {
      if (!validos.includes(tel)) validos.push(tel);
    } else {
      invalidos.push(limpio);
    }
  }
  return { validos, invalidos };
}

/**
 * Arma el body para POST /{phone_number_id}/messages.
 * `media` = { id, filename } cuando el encabezado es imagen/video/documento.
 */
export function armarPayloadDirectSend(datos, to, media = null) {
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    category: datos.categoria,
  };

  if (datos.tipo === 'texto') {
    payload.type = 'text';
    payload.text = { body: datos.cuerpo };
  } else {
    const interactive = { body: { text: datos.cuerpo } };
    if (datos.encabezado) {
      if (datos.encabezado.tipo === 'texto') {
        interactive.header = { type: 'text', text: datos.encabezado.texto };
      } else {
        const t = datos.encabezado.tipo;
        const obj = { id: media?.id };
        if (t === 'document' && media?.filename) obj.filename = media.filename;
        interactive.header = { type: t, [t]: obj };
      }
    }
    if (datos.pie) interactive.footer = { text: datos.pie };

    if (datos.tipo === 'botones') {
      interactive.type = 'button';
      interactive.action = {
        buttons: datos.botones.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.titulo } })),
      };
    } else if (datos.tipo === 'cta') {
      interactive.type = 'cta_url';
      interactive.action = { name: 'cta_url', parameters: { display_text: datos.cta.texto, url: datos.cta.url } };
    } else if (datos.tipo === 'otp') {
      interactive.type = 'button';
      interactive.action = { buttons: [{ type: 'otp', otp: datos.otp }] };
    }
    payload.type = 'interactive';
    payload.interactive = interactive;
  }

  if (datos.nombrePlantilla) payload.direct_send_config = { template_name: datos.nombrePlantilla };
  if (datos.ttlSegundos) payload.ttl_seconds = datos.ttlSegundos;
  return payload;
}

const MENSAJES_POR_ENVIO = 200; // números que el historial lista por envío

export function puedeUsarDirectSend(cliente) {
  return Boolean(cliente && (cliente.es_admin || cliente.direct_send_habilitado));
}

/** Etiqueta corta para el historial (campanas.template_nombre). */
function etiquetaCampana(datos) {
  if (datos.nombrePlantilla) return datos.nombrePlantilla;
  const tipos = { texto: 'texto', botones: 'botones', cta: 'enlace', otp: 'código' };
  return `Direct Send · ${datos.categoria} · ${tipos[datos.tipo]}`;
}

/**
 * Número con el que se manda. El admin puede elegir uno de sus números
 * (`whatsapp_numeros`); cualquier otro cliente usa el que tiene asignado.
 */
function resolverNumero(cliente, numeroId) {
  if (cliente.es_admin && numeroId) {
    const n = db
      .prepare('SELECT phone_number_id, access_token, waba_id FROM whatsapp_numeros WHERE id = ? AND cliente_id = ?')
      .get(Number(numeroId), cliente.id);
    if (!n) return { error: 'Ese número no es tuyo o no existe.' };
    return { numero: n };
  }
  if (!isWhatsAppConfigured(cliente.phone_number_id, cliente.access_token)) {
    return { error: 'Esta cuenta todavía no tiene un número de WhatsApp conectado.' };
  }
  let wabaId = cliente.waba_id;
  if (!wabaId) {
    wabaId = db.prepare('SELECT waba_id FROM whatsapp_numeros WHERE phone_number_id = ? AND waba_id IS NOT NULL LIMIT 1').get(cliente.phone_number_id)?.waba_id;
  }
  return { numero: { phone_number_id: cliente.phone_number_id, access_token: cliente.access_token, waba_id: wabaId || null } };
}

const uploadEncabezado = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 64 * 1024 * 1024 },
});

const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

/** Envíos con una tanda saliendo ahora mismo: evita que dos peticiones se pisen y dupliquen mensajes. */
const tandasEnCurso = new Set();

/**
 * Envío ya empezado al que se le quiere sumar otra tanda. El panel parte las
 * listas grandes en tandas de LIMITES.telefonos; todas quedan en la misma
 * campaña, así que solo se acepta si es del mismo cliente, el mismo mensaje
 * y el mismo número.
 */
function buscarEnvioAbierto({ campanaId, clienteId, datos, phoneNumberId }) {
  const campana = db
    .prepare(`SELECT * FROM campanas WHERE id = ? AND cliente_id = ? AND origen = 'direct_send'`)
    .get(Number(campanaId) || 0, clienteId);
  if (!campana) return { status: 404, error: 'No se encontró el envío que quieres continuar.' };
  let guardado = {};
  try {
    guardado = JSON.parse(campana.parametros_json) || {};
  } catch {
    guardado = {};
  }
  if (JSON.stringify(guardado.direct_send) !== JSON.stringify(datos) || guardado.phone_number_id !== phoneNumberId) {
    return { status: 409, error: 'El mensaje o el número cambiaron. Empieza un envío nuevo.' };
  }
  return { campana, mediaNombre: guardado.media_nombre || null };
}

// ==================== ROUTER (sesión del panel) ====================

export function crearRouterDirectSend({ clienteActual }) {
  const router = express.Router();

  router.use((req, res, next) => {
    const cliente = clienteActual(req);
    if (!puedeUsarDirectSend(cliente)) {
      return res.status(403).json({ error: 'Send (beta) no está activo para tu cuenta.' });
    }
    req.clienteDS = cliente;
    next();
  });

  /**
   * POST /api/direct-send/enviar  (multipart)
   *   datos:   JSON con el formulario (ver validarDirectSend + telefonos, numero_id
   *            y, para sumar otra tanda a un envío ya empezado, campana_id)
   *   archivo: encabezado imagen/video/documento (solo en la primera tanda)
   *
   * Los teléfonos que ya están en ese envío se omiten, así que repetir una
   * tanda no manda ni cobra dos veces.
   */
  router.post('/enviar', (req, res) => {
    uploadEncabezado.single('archivo')(req, res, async (errSubida) => {
      if (errSubida) return res.status(400).json({ error: errSubida.message });
      const cliente = req.clienteDS;

      let entrada;
      try {
        entrada = JSON.parse(req.body?.datos || '{}');
      } catch {
        return res.status(400).json({ error: 'Formato inválido en los datos del mensaje.' });
      }

      const { datos, error } = validarDirectSend(entrada);
      if (error) return res.status(400).json({ error });

      const { validos: telefonos, invalidos } = normalizarTelefonos(entrada.telefonos);
      if (invalidos.length) return res.status(400).json({ error: `Teléfonos inválidos: ${invalidos.slice(0, 5).join(', ')}` });
      if (telefonos.length === 0) return res.status(400).json({ error: 'Agrega al menos un teléfono.' });
      if (telefonos.length > LIMITES.telefonos) return res.status(400).json({ error: `Máximo ${LIMITES.telefonos} teléfonos por envío en la beta.` });

      const { numero, error: errNumero } = resolverNumero(cliente, entrada.numero_id);
      if (errNumero) return res.status(400).json({ error: errNumero });

      let previo = null;
      if (entrada.campana_id) {
        previo = buscarEnvioAbierto({ campanaId: entrada.campana_id, clienteId: cliente.id, datos, phoneNumberId: numero.phone_number_id });
        if (previo.error) return res.status(previo.status).json({ error: previo.error });
      }

      const esMedia = datos.encabezado && TIPOS_ENCABEZADO_MEDIA.includes(datos.encabezado.tipo);
      if (esMedia && !previo && !req.file) return res.status(400).json({ error: 'Sube el archivo del encabezado.' });
      if (esMedia && !previo) {
        const ext = path.extname(req.file.originalname).toLowerCase();
        if (!EXT_POR_TIPO[datos.encabezado.tipo].includes(ext)) {
          return res.status(400).json({ error: `Formato no soportado para el encabezado. Usa: ${EXT_POR_TIPO[datos.encabezado.tipo].join(', ')}` });
        }
      }

      let campanaId = previo ? previo.campana.id : null;
      if (campanaId && tandasEnCurso.has(campanaId)) {
        return res.status(409).json({ error: 'La tanda anterior todavía se está enviando. Espera un momento y vuelve a intentar.' });
      }
      // Se marca antes de cualquier await, para que no entren dos tandas a la vez.
      if (campanaId) tandasEnCurso.add(campanaId);

      try {
        let pendientes = telefonos;
        if (previo) {
          const yaEsta = db.prepare('SELECT 1 FROM envios WHERE campana_id = ? AND telefono = ?');
          pendientes = telefonos.filter((tel) => !yaEsta.get(campanaId, tel));
          if (pendientes.length === 0) {
            return res.json({ campana_id: campanaId, enviados: 0, fallidos: 0, omitidos: telefonos.length, resultados: [] });
          }
        }

        // Cobro: igual que campañas y API. Admin gratis; empresa gestionada
        // va a su factura; independiente paga con plan o créditos.
        const categoriaCobro = datos.categoria.toUpperCase();
        const encabezadoTipo = esMedia ? datos.encabezado.tipo : null;
        let cobro = null;
        if (esClienteIndependiente(cliente)) {
          cobro = decidirCobro(cliente.id, categoriaCobro, encabezadoTipo);
          if (previo && previo.campana.canal_cobro !== cobro.tipo) {
            return res.status(409).json({ error: 'Tu forma de cobro cambió durante el envío. Empieza un envío nuevo con los pendientes.' });
          }
          const necesario = cobro.porMensaje * pendientes.length;
          if (cobro.tipo === 'plan') {
            const libres = cuotaRestante(cliente.id)?.mediosLibres ?? 0;
            if (necesario > libres) return res.status(409).json({ error: `Tu plan solo tiene cupo para ${Math.floor(libres / cobro.porMensaje)} mensajes más.` });
          } else if (cliente.creditos < necesario) {
            return res.status(402).json({ error: `No te alcanzan los créditos: este envío necesita ${necesario} y tienes ${cliente.creditos}.` });
          }
        }

        // Encabezado con archivo: se sube una sola vez y se reusa el id.
        let media = null;
        if (esMedia && previo) {
          media = { id: previo.campana.imagen_media_id, filename: previo.mediaNombre };
        } else if (esMedia) {
          let { buffer, mimetype } = req.file;
          if (datos.encabezado.tipo === 'video') {
            const norm = await normalizarVideoWhatsApp(buffer);
            buffer = norm.buffer;
            mimetype = norm.mimetype;
            if (!norm.convertido) console.warn(`[direct-send] video sin normalizar: ${norm.error}`);
            if (buffer.length > MAX_VIDEO_BYTES) return res.status(400).json({ error: 'El video supera los 16MB que permite WhatsApp.' });
          }
          if (datos.encabezado.tipo === 'document') mimetype = 'application/pdf';
          const subida = await subirMedia(buffer, mimetype, numero.phone_number_id, numero.access_token, req.file.originalname);
          if (!subida.ok) return res.status(502).json({ error: `No se pudo subir el archivo a WhatsApp: ${subida.error}` });
          media = { id: subida.mediaId, filename: req.file.originalname };
        }

        if (previo) {
          db.prepare(`UPDATE campanas SET estado = 'procesando', total_contactos = total_contactos + ? WHERE id = ?`).run(pendientes.length, campanaId);
        } else {
          campanaId = Number(db
            .prepare(
              `INSERT INTO campanas (template_nombre, idioma, parametros_json, imagen_media_id, encabezado_tipo, total_contactos, estado,
                                     cliente_id, origen, categoria_plantilla, canal_cobro)
               VALUES (?, 'es', ?, ?, ?, ?, 'procesando', ?, 'direct_send', ?, ?)`
            )
            .run(
              etiquetaCampana(datos),
              JSON.stringify({ direct_send: datos, phone_number_id: numero.phone_number_id, media_nombre: media?.filename || null }),
              media?.id || null,
              encabezadoTipo,
              pendientes.length,
              cliente.id,
              cobro ? categoriaCobro : null,
              cobro?.tipo || null
            ).lastInsertRowid);
          tandasEnCurso.add(campanaId);
        }

        const insertarEnvio = db.prepare(`INSERT INTO envios (campana_id, telefono, estado) VALUES (?, ?, 'enviando')`);
        const actualizarEnvio = db.prepare('UPDATE envios SET estado = ?, error = ?, wa_message_id = ? WHERE id = ?');
        const resultados = [];
        let aceptados = 0;
        const delay = Number(process.env.ENVIO_DELAY_MS) || 250;

        for (const [i, tel] of pendientes.entries()) {
          if (i > 0) await pausa(delay);
          const envioId = insertarEnvio.run(campanaId, tel).lastInsertRowid;
          const r = await sendDirect({
            payload: armarPayloadDirectSend(datos, tel, media),
            phoneNumberId: numero.phone_number_id,
            accessToken: numero.access_token,
          });
          actualizarEnvio.run(r.ok ? 'enviado' : 'fallido', r.ok ? null : r.error, r.messageId || null, envioId);
          if (r.ok) {
            aceptados++;
            try {
              cobrarEnvio({ cobro, clienteId: cliente.id, campanaId, motivo: `Send (beta): ${etiquetaCampana(datos)}` });
            } catch (err) {
              console.error('[direct-send] no se pudo registrar el cobro:', err);
            }
          }
          resultados.push({ telefono: tel, ok: r.ok, error: r.ok ? null : r.error, wa_message_id: r.messageId || null });
        }

        if (cobro && aceptados) {
          const col = cobro.tipo === 'plan' ? 'plan_medios_consumidos' : 'creditos_consumidos';
          db.prepare(`UPDATE campanas SET ${col} = COALESCE(${col}, 0) + ? WHERE id = ?`).run(aceptados * cobro.porMensaje, campanaId);
        }
        db.prepare(`UPDATE campanas SET estado = 'completada' WHERE id = ?`).run(campanaId);

        res.status(aceptados ? 201 : 422).json({
          campana_id: campanaId,
          enviados: aceptados,
          fallidos: pendientes.length - aceptados,
          omitidos: telefonos.length - pendientes.length,
          resultados,
        });
      } catch (err) {
        console.error('[direct-send] error al enviar:', err);
        if (!res.headersSent) res.status(500).json({ error: 'No se pudo completar el envío. Revisa el historial antes de reintentar.' });
      } finally {
        if (campanaId) tandasEnCurso.delete(campanaId);
      }
    });
  });

  /**
   * Últimos envíos, con el estado de cada mensaje. Cada cuenta ve solo sus
   * Send; el admin ve además los de todas las empresas y lo enviado por la API
   * (`?ver=todos|mios|empresas|api`).
   */
  router.get('/historial', (req, res) => {
    const yo = req.clienteDS;
    let condicion = `c.cliente_id = ? AND c.origen = 'direct_send'`;
    let params = [yo.id];
    if (yo.es_admin) {
      const origenes = `c.origen IN ('direct_send', 'api')`;
      const filtros = {
        todos: [origenes, []],
        mios: [`c.cliente_id = ? AND ${origenes}`, [yo.id]],
        empresas: [`c.cliente_id <> ? AND ${origenes}`, [yo.id]],
        api: [`c.origen = 'api'`, []],
      };
      [condicion, params] = filtros[req.query.ver] || filtros.todos;
    }

    const campanas = db
      .prepare(
        `SELECT c.id, c.template_nombre, c.cliente_id, c.origen, c.creado_en, c.parametros_json,
                cl.nombre_negocio, cl.email, k.nombre AS llave_nombre
           FROM campanas c
           LEFT JOIN clientes cl ON cl.id = c.cliente_id
           LEFT JOIN api_llaves k ON k.id = c.api_llave_id
          WHERE ${condicion} ORDER BY c.id DESC LIMIT 30`
      )
      .all(...params);
    const contar = db.prepare('SELECT estado, COUNT(*) AS n FROM envios WHERE campana_id = ? GROUP BY estado');
    // Una campaña diaria de la API puede tener miles: se listan solo los más recientes.
    const recientes = db.prepare(
      `SELECT telefono, estado, error, meta_template_id, creado_en FROM envios WHERE campana_id = ? ORDER BY id DESC LIMIT ${MENSAJES_POR_ENVIO}`
    );
    const etiquetaNumero = db.prepare('SELECT etiqueta FROM whatsapp_numeros WHERE phone_number_id = ? AND etiqueta IS NOT NULL LIMIT 1');

    res.json({
      envios: campanas.map((c) => {
        let guardado = null;
        try {
          guardado = JSON.parse(c.parametros_json);
        } catch {
          guardado = null;
        }
        const detalle = guardado?.direct_send || null;
        const conteo = Object.fromEntries(contar.all(c.id).map((f) => [f.estado, f.n]));
        return {
          id: c.id,
          etiqueta: c.template_nombre,
          categoria: detalle?.categoria || null,
          tipo: detalle?.tipo || null,
          cuerpo: detalle?.cuerpo || null,
          creado_en: c.creado_en ? `${c.creado_en.replace(' ', 'T')}Z` : null,
          origen: c.origen,
          // Datos de otras cuentas: solo viajan al admin.
          ...(yo.es_admin && {
            cuenta: c.cliente_id === yo.id ? 'Tu cuenta' : c.nombre_negocio || c.email || `Cuenta ${c.cliente_id}`,
            numero: guardado?.phone_number_id ? etiquetaNumero.get(guardado.phone_number_id)?.etiqueta || guardado.phone_number_id : null,
            llave: c.llave_nombre || null,
          }),
          conteo,
          total: Object.values(conteo).reduce((suma, n) => suma + n, 0),
          mensajes: recientes.all(c.id).reverse(),
        };
      }),
    });
  });

  /** Plantillas que Meta generó automáticamente a partir de Direct Send. */
  router.get('/plantillas-generadas', async (req, res) => {
    const { numero, error } = resolverNumero(req.clienteDS, req.query.numero_id);
    if (error) return res.status(400).json({ error });
    if (!numero.waba_id) return res.status(400).json({ error: 'No se encontró la cuenta de WhatsApp Business (WABA) de este número.' });
    const r = await listarPlantillasGeneradas({ wabaId: numero.waba_id, accessToken: numero.access_token });
    if (!r.ok) return res.status(502).json({ error: r.error });
    res.json({ plantillas: r.plantillas });
  });

  return router;
}
