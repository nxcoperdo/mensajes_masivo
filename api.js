import express from 'express';
import crypto from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import rateLimit from 'express-rate-limit';
import { db } from './db.js';
import { sendTemplate, subirMedia, normalizePhone, isWhatsAppConfigured } from './whatsapp.js';
import { normalizarVideoWhatsApp, MAX_VIDEO_BYTES } from './video.js';
import { decidirCobro, cobrarEnvio } from './campanas.js';
import { esClienteIndependiente, costoPorMensaje, CATEGORIAS_CREDITO } from './creditos.js';
import { clienteTienePlanActivo, pesoMensaje, cuotaRestante } from './planes.js';

/**
 * API pública v1: sistemas externos (una barbería, un sistema que Code
 * Repair Tech le hizo a un cliente, apps internas) mandan plantillas
 * aprobadas por WhatsApp con una llave `Authorization: Bearer dl_live_...`.
 *
 * El cobro sigue al DUEÑO de la llave, con la misma regla de las campañas:
 *  - admin (Code Repair Tech)  -> llave interna, no se cobra
 *  - empresa gestionada        -> se factura por mensaje (cuenta `envios`)
 *  - cliente independiente     -> descuenta créditos o cuota del plan
 *
 * Cada envío queda en `envios`, colgado de una campaña origen='api' por
 * (llave, plantilla, día en Bogotá). Así el webhook de estados, los
 * reembolsos de fallidos, el historial y la facturación funcionan igual.
 */

export const PREFIJO_TOKEN = 'dl_live_';
const ZONA_HORARIA = process.env.FACTURA_TIMEZONE || 'America/Bogota';
const MAX_IMAGEN_BYTES = 5 * 1024 * 1024;

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** Crea una llave y devuelve el token completo (única vez que existe en claro). */
export function crearLlave({ clienteId, nombre, creadaPorClienteId }) {
  const token = PREFIJO_TOKEN + crypto.randomBytes(32).toString('base64url');
  const result = db
    .prepare('INSERT INTO api_llaves (cliente_id, nombre, prefijo, hash, creada_por_cliente_id) VALUES (?, ?, ?, ?, ?)')
    .run(clienteId, nombre, token.slice(0, PREFIJO_TOKEN.length + 6), hashToken(token), creadaPorClienteId);
  const llave = db.prepare('SELECT * FROM api_llaves WHERE id = ?').get(result.lastInsertRowid);
  return { llave, token };
}

function fechaBogota() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONA_HORARIA, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function error(res, status, codigo, mensaje, extra = {}) {
  return res.status(status).json({ error: codigo, mensaje, ...extra });
}

// ==================== AUTENTICACIÓN ====================

function autenticarLlave(req, res, next) {
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token.startsWith(PREFIJO_TOKEN)) {
    return error(res, 401, 'no_autenticado', 'Falta la llave. Envíala en el header Authorization: Bearer dl_live_...');
  }
  const llave = db.prepare('SELECT * FROM api_llaves WHERE hash = ?').get(hashToken(token));
  if (!llave || llave.revocada_en) {
    return error(res, 401, 'llave_invalida', 'La llave no existe o fue revocada.');
  }
  const cliente = db.prepare('SELECT * FROM clientes WHERE id = ?').get(llave.cliente_id);
  if (!cliente) return error(res, 401, 'llave_invalida', 'La cuenta de esta llave ya no existe.');
  db.prepare(`UPDATE api_llaves SET ultimo_uso_en = datetime('now') WHERE id = ?`).run(llave.id);
  req.apiLlave = llave;
  req.apiCliente = cliente;
  next();
}

// ==================== ENCABEZADO POR URL ====================

function esIpPrivada(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return esIpPrivada(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

/** Cache por (número, url) por 12 h: una barbería que manda siempre la misma
 * imagen no la vuelve a subir a Meta en cada mensaje. */
const cacheMedia = new Map();
const TTL_MEDIA_MS = 12 * 60 * 60 * 1000;

/**
 * Descarga el encabezado desde una URL pública (solo https, sin IPs
 * internas) y lo sube a Meta. Devuelve { mediaId } o { error }.
 */
async function prepararEncabezado({ tipo, url }, phoneNumberId, accessToken) {
  const clave = `${phoneNumberId}|${tipo}|${url}`;
  const cacheado = cacheMedia.get(clave);
  if (cacheado && cacheado.expira > Date.now()) return { mediaId: cacheado.mediaId };

  let destino;
  try {
    destino = new URL(url);
  } catch {
    return { error: 'La URL del encabezado no es válida.' };
  }
  if (destino.protocol !== 'https:') return { error: 'La URL del encabezado debe empezar por https://' };
  try {
    const direcciones = await dns.lookup(destino.hostname, { all: true });
    if (direcciones.some((d) => esIpPrivada(d.address))) return { error: 'La URL del encabezado no es pública.' };
  } catch {
    return { error: 'No se pudo resolver el dominio de la URL del encabezado.' };
  }

  let respuesta;
  try {
    respuesta = await fetch(destino, { redirect: 'error', signal: AbortSignal.timeout(20000) });
  } catch (err) {
    return { error: `No se pudo descargar el encabezado: ${err.message}` };
  }
  if (!respuesta.ok) return { error: `No se pudo descargar el encabezado (HTTP ${respuesta.status}).` };

  const limite = tipo === 'video' ? MAX_VIDEO_BYTES * 2 : MAX_IMAGEN_BYTES;
  const mimetype = String(respuesta.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const permitido = tipo === 'video' ? mimetype.startsWith('video/') : ['image/jpeg', 'image/png'].includes(mimetype);
  if (!permitido) {
    return { error: tipo === 'video' ? 'La URL no devuelve un video.' : 'La imagen debe ser JPG o PNG.' };
  }
  if (Number(respuesta.headers.get('content-length') || 0) > limite) {
    return { error: 'El archivo del encabezado es demasiado grande.' };
  }
  let buffer = Buffer.from(await respuesta.arrayBuffer());
  if (buffer.length > limite) return { error: 'El archivo del encabezado es demasiado grande.' };

  let mime = mimetype;
  if (tipo === 'video') {
    const norm = await normalizarVideoWhatsApp(buffer);
    buffer = norm.buffer;
    mime = norm.mimetype;
    if (!norm.convertido) console.warn(`[api] video de encabezado enviado sin normalizar: ${norm.error}`);
    if (buffer.length > MAX_VIDEO_BYTES) return { error: 'El video supera los 16MB que permite WhatsApp.' };
  }

  const subida = await subirMedia(buffer, mime, phoneNumberId, accessToken);
  if (!subida.ok) return { error: `No se pudo subir el encabezado a WhatsApp: ${subida.error}` };
  cacheMedia.set(clave, { mediaId: subida.mediaId, expira: Date.now() + TTL_MEDIA_MS });
  return { mediaId: subida.mediaId };
}

// ==================== HELPERS ====================

function contarVariables(texto) {
  const numeros = new Set();
  for (const m of String(texto || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)) numeros.add(Number(m[1]));
  return numeros.size;
}

function serializarEnvio(fila) {
  return {
    id: fila.id,
    telefono: fila.telefono,
    plantilla: fila.template_nombre,
    estado: fila.estado,
    error: fila.error || null,
    wa_message_id: fila.wa_message_id || null,
    referencia_externa: fila.referencia_externa || null,
    creado_en: fila.creado_en ? `${fila.creado_en.replace(' ', 'T')}Z` : null,
  };
}

const SELECT_ENVIO = `
  SELECT e.*, c.template_nombre, c.cliente_id
  FROM envios e JOIN campanas c ON c.id = e.campana_id
`;

/** Busca (o crea) la campaña API del día para esta llave + plantilla. */
function campanaApiDelDia({ llave, clienteId, plantilla, idioma, encabezadoTipo, categoria, cobro }) {
  const fecha = fechaBogota();
  const existente = db
    .prepare(
      `SELECT * FROM campanas WHERE origen = 'api' AND api_llave_id = ? AND template_nombre = ? AND fecha_api = ?
         AND COALESCE(encabezado_tipo, '') = ? AND COALESCE(canal_cobro, '') = ? ORDER BY id LIMIT 1`
    )
    .get(llave.id, plantilla, fecha, encabezadoTipo || '', cobro?.tipo || '');
  if (existente) return existente;
  const result = db
    .prepare(
      `INSERT INTO campanas (template_nombre, idioma, parametros_json, encabezado_tipo, total_contactos, estado, cliente_id,
                             origen, api_llave_id, fecha_api, categoria_plantilla, canal_cobro)
       VALUES (?, ?, '[]', ?, 0, 'completada', ?, 'api', ?, ?, ?, ?)`
    )
    .run(plantilla, idioma, encabezadoTipo, clienteId, llave.id, fecha, cobro ? categoria : null, cobro?.tipo || null);
  return db.prepare('SELECT * FROM campanas WHERE id = ?').get(result.lastInsertRowid);
}

// ==================== ROUTER ====================

export function crearRouterApi() {
  const router = express.Router();

  // Límite por llave (no por IP): un sistema con muchos usuarios detrás de
  // una sola IP no debería frenarse por otro.
  const limitePorLlave = rateLimit({
    windowMs: 60 * 1000,
    max: Number(process.env.API_LIMITE_POR_MINUTO) || 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `llave:${req.apiLlave?.id}`,
    message: { error: 'demasiadas_solicitudes', mensaje: 'Superaste el límite de solicitudes por minuto. Espera un momento.' },
  });

  router.use(autenticarLlave, limitePorLlave);

  /** Plantillas aprobadas de la cuenta, para saber qué se puede mandar. */
  router.get('/plantillas', (req, res) => {
    const filas = db
      .prepare(
        `SELECT nombre, idioma, categoria, header_tipo, body_texto FROM plantillas_solicitudes
         WHERE cliente_id = ? AND estado = 'lista_para_enviar' ORDER BY nombre COLLATE NOCASE`
      )
      .all(req.apiCliente.id);
    res.json({
      plantillas: filas.map((p) => ({
        nombre: p.nombre,
        idioma: p.idioma,
        categoria: p.categoria,
        encabezado: p.header_tipo === 'NONE' ? null : p.header_tipo.toLowerCase(),
        variables: contarVariables(p.body_texto),
        texto: p.body_texto,
      })),
    });
  });

  router.post('/mensajes', async (req, res) => {
    const cliente = req.apiCliente;
    const llave = req.apiLlave;
    const body = req.body || {};

    // ---- Validación ----
    const telefono = normalizePhone(String(body.telefono || ''));
    if (!telefono || telefono.length < 8) return error(res, 400, 'telefono_invalido', 'Envía un "telefono" válido.');
    const plantilla = String(body.plantilla || '').trim();
    if (!plantilla) return error(res, 400, 'falta_plantilla', 'Envía el nombre de la "plantilla" aprobada.');
    const idioma = String(body.idioma || '').trim() || null;
    if (body.parametros !== undefined && !Array.isArray(body.parametros)) {
      return error(res, 400, 'parametros_invalidos', '"parametros" debe ser una lista de textos, en el orden {{1}}, {{2}}…');
    }
    const parametros = (body.parametros || []).map((p) => String(p ?? '').trim());
    const vacio = parametros.findIndex((p) => !p);
    if (vacio !== -1) return error(res, 400, 'parametro_vacio', `El parámetro {{${vacio + 1}}} está vacío. WhatsApp no acepta variables vacías.`);
    const referencia = body.referencia_externa == null ? null : String(body.referencia_externa).trim().slice(0, 120) || null;
    // Variable del botón de URL dinámica (p. ej. "Copiar código" de las plantillas de autenticación)
    const botonUrl = body.boton_url == null ? null : String(body.boton_url).trim() || null;

    let encabezado = null;
    if (body.encabezado) {
      const tipo = String(body.encabezado.tipo || '').toLowerCase();
      if (!['image', 'video'].includes(tipo) || !body.encabezado.url) {
        return error(res, 400, 'encabezado_invalido', 'El "encabezado" debe ser { "tipo": "image" | "video", "url": "https://..." }.');
      }
      encabezado = { tipo, url: String(body.encabezado.url) };
    }

    // ---- Idempotencia: misma referencia con la misma llave = mismo envío ----
    if (referencia) {
      const previo = db
        .prepare(`${SELECT_ENVIO} WHERE e.api_llave_id = ? AND e.referencia_externa = ?`)
        .get(llave.id, referencia);
      if (previo) return res.status(200).json({ ...serializarEnvio(previo), duplicado: true });
    }

    // ---- Número desde el que sale ----
    let phoneNumberId = cliente.phone_number_id;
    let accessToken = cliente.access_token;
    if (body.numero_id != null) {
      const numero = db.prepare('SELECT * FROM whatsapp_numeros WHERE id = ? AND cliente_id = ?').get(body.numero_id, cliente.id);
      if (!numero) return error(res, 404, 'numero_no_encontrado', 'Ese "numero_id" no está entre los números de tu cuenta.');
      phoneNumberId = numero.phone_number_id;
      accessToken = numero.access_token;
    }
    if (!isWhatsAppConfigured(phoneNumberId, accessToken)) {
      return error(res, 409, 'whatsapp_no_conectado', 'Esta cuenta todavía no tiene un número de WhatsApp conectado.');
    }

    // ---- Plantilla registrada (idioma y categoría) ----
    const registrada = db
      .prepare(
        `SELECT * FROM plantillas_solicitudes WHERE cliente_id = ? AND nombre = ? AND estado != 'cancelada'
         ORDER BY (estado = 'lista_para_enviar') DESC, id DESC LIMIT 1`
      )
      .get(cliente.id, plantilla);
    const idiomaFinal = idioma || registrada?.idioma || 'es';
    const esAutenticacion = String(registrada?.categoria || body.categoria || '').toUpperCase() === 'AUTHENTICATION';

    // ---- Cobro: solo clientes independientes (admin = interna, gestionada = factura) ----
    let categoria = null;
    let cobro = null;
    if (esClienteIndependiente(cliente)) {
      categoria = String(registrada?.categoria || body.categoria || '').toUpperCase();
      if (!CATEGORIAS_CREDITO.includes(categoria)) {
        return error(res, 422, 'falta_categoria', 'No encontramos esta plantilla en tu cuenta. Envía "categoria": MARKETING, UTILITY o AUTHENTICATION para calcular el costo.');
      }
      cobro = decidirCobro(cliente.id, categoria, encabezado?.tipo || null);
      if (clienteTienePlanActivo(cliente)) {
        const { mediosLibres } = cuotaRestante(cliente.id) || { mediosLibres: 0 };
        if (pesoMensaje(categoria) > mediosLibres) {
          return error(res, 409, 'cuota_insuficiente', 'Tu plan ya no tiene mensajes disponibles este mes.');
        }
      } else {
        const costo = costoPorMensaje(categoria, encabezado?.tipo || null);
        const saldo = db.prepare('SELECT creditos FROM clientes WHERE id = ?').get(cliente.id).creditos;
        if (saldo < costo) {
          return error(res, 402, 'creditos_insuficientes', `No te alcanzan los créditos: este mensaje cuesta ${costo} y tienes ${saldo}.`, { costo, saldo });
        }
      }
    }

    // ---- Encabezado ----
    let headerMediaId = null;
    if (encabezado) {
      const preparado = await prepararEncabezado(encabezado, phoneNumberId, accessToken);
      if (preparado.error) return error(res, 422, 'encabezado_invalido', preparado.error);
      headerMediaId = preparado.mediaId;
    }

    // ---- Envío ----
    const campana = campanaApiDelDia({ llave, clienteId: cliente.id, plantilla, idioma: idiomaFinal, encabezadoTipo: encabezado?.tipo || null, categoria, cobro });

    // Se reserva la fila ANTES de llamar a Meta: si llegan dos requests con la
    // misma referencia al mismo tiempo, el índice único frena al segundo.
    let envioId;
    try {
      envioId = db
        .prepare(
          `INSERT INTO envios (campana_id, contacto_id, telefono, nombre, estado, error, wa_message_id, api_llave_id, referencia_externa)
           VALUES (?, NULL, ?, NULL, 'enviando', NULL, NULL, ?, ?)`
        )
        .run(campana.id, telefono, llave.id, referencia).lastInsertRowid;
    } catch (err) {
      if (referencia && String(err.message).includes('UNIQUE')) {
        const previo = db.prepare(`${SELECT_ENVIO} WHERE e.api_llave_id = ? AND e.referencia_externa = ?`).get(llave.id, referencia);
        if (previo) return res.status(200).json({ ...serializarEnvio(previo), duplicado: true });
      }
      throw err;
    }

    const resultado = await sendTemplate({
      to: telefono,
      template: plantilla,
      languageCode: idiomaFinal,
      parameters: parametros,
      phoneNumberId,
      accessToken,
      headerMediaId,
      headerMediaTipo: encabezado?.tipo,
      // Las plantillas de autenticación traen siempre el botón "Copiar código":
      // si no mandan boton_url, va el mismo código del cuerpo ({{1}}).
      urlButtonParam: botonUrl ?? (esAutenticacion ? parametros[0] : null),
    });

    db.prepare('UPDATE envios SET estado = ?, error = ?, wa_message_id = ? WHERE id = ?').run(
      resultado.ok ? 'enviado' : 'fallido',
      resultado.ok ? null : resultado.error,
      resultado.messageId || null,
      envioId
    );
    db.prepare('UPDATE campanas SET total_contactos = total_contactos + 1 WHERE id = ?').run(campana.id);

    if (resultado.ok && cobro) {
      cobrarEnvio({ cobro, clienteId: cliente.id, campanaId: campana.id, motivo: `API "${llave.nombre}": plantilla "${plantilla}" (${categoria})` });
      const columna = cobro.tipo === 'plan' ? 'plan_medios_consumidos' : 'creditos_consumidos';
      db.prepare(`UPDATE campanas SET ${columna} = COALESCE(${columna}, 0) + ? WHERE id = ?`).run(cobro.porMensaje, campana.id);
    }

    const fila = db.prepare(`${SELECT_ENVIO} WHERE e.id = ?`).get(envioId);
    res.status(resultado.ok ? 201 : 422).json(serializarEnvio(fila));
  });

  router.get('/mensajes/:id', (req, res) => {
    const fila = db.prepare(`${SELECT_ENVIO} WHERE e.id = ? AND c.cliente_id = ?`).get(req.params.id, req.apiCliente.id);
    if (!fila) return error(res, 404, 'no_encontrado', 'No existe un mensaje con ese id en tu cuenta.');
    res.json(serializarEnvio(fila));
  });

  router.use((req, res) => error(res, 404, 'ruta_no_encontrada', 'Esa ruta no existe en la API v1.'));

  return router;
}
