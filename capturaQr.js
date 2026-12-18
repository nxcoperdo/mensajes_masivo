import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { db } from './db.js';

/**
 * "Capturar contactos": la persona escanea un QR (como en WhatsApp Web) y
 * obtiene los números de sus chats individuales y de los miembros de sus
 * grupos. Usa Baileys, una conexión NO autorizada por WhatsApp: el número
 * escaneado puede quedar bloqueado (la pantalla lo avisa y exige aceptarlo).
 *
 * La sesión es desechable: escanear → leer → `logout` (el dispositivo
 * desaparece del teléfono) → borrar credenciales. La lista queda solo en
 * memoria MINUTOS_RESULTADO; a la base de datos llega únicamente lo que la
 * persona marque para agregar a Contactos. Los mensajes no se guardan.
 */

const MAX_SESIONES_ACTIVAS = 2;
const MS_ESCANEAR = 3 * 60_000;
const MS_LECTURA_MAX = 5 * 60_000;
const MS_LECTURA_MIN = 45_000;
const MS_SILENCIO = 30_000; // sin historial nuevo en este lapso = ya llegó todo
const MS_SILENCIO_COMPLETO = 12_000; // cuando WhatsApp ya reportó 100 %
const MINUTOS_RESULTADO = 30;
const PREFIJO_DIR = 'dl-qr-';

// Credenciales que hayan quedado de un reinicio a mitad de una captura.
for (const nombre of fs.readdirSync(os.tmpdir())) {
  if (nombre.startsWith(PREFIJO_DIR)) fs.rmSync(path.join(os.tmpdir(), nombre), { recursive: true, force: true });
}

export function puedeCapturarQr(cliente) {
  return Boolean(cliente && (cliente.es_admin || cliente.qr_contactos_habilitado));
}

/** Celular colombiano con indicativo: los únicos que se pueden agregar (normalizePhone antepone 57 a todo). */
export function esCelularColombiano(telefono) {
  return /^573\d{9}$/.test(telefono);
}

// ==================== EXTRACCIÓN (sin red, se puede probar sola) ====================

const esPn = (jid) => /@(s\.whatsapp\.net|c\.us)$/.test(jid || '');
const esLid = (jid) => /@lid$/.test(jid || '');
const usuario = (jid) => String(jid || '').split('@')[0].split(':')[0];

/** Junta lo que van entregando los eventos de Baileys y al final arma la lista. */
export function crearRecolector() {
  const nombres = new Map(); // usuario (pn o lid) → nombre
  const lidAPn = new Map(); // usuario lid → número
  const chats = new Map(); // usuario del chat → { jid, escribio }
  let grupos = [];

  const relacionar = (a, b) => {
    if (esLid(a) && esPn(b)) lidAPn.set(usuario(a), usuario(b));
    else if (esPn(a) && esLid(b)) lidAPn.set(usuario(b), usuario(a));
  };
  const nombrar = (jid, nombre, pisar = false) => {
    if (jid && nombre && (pisar || !nombres.has(usuario(jid)))) nombres.set(usuario(jid), String(nombre).trim());
  };
  const chat = (jid, escribio = false) => {
    if (!esPn(jid) && !esLid(jid)) return; // grupos, estados, difusiones y canales quedan fuera
    const previo = chats.get(usuario(jid));
    chats.set(usuario(jid), { jid, escribio: escribio || Boolean(previo?.escribio) });
  };

  return {
    contactos(lista = []) {
      for (const c of lista) {
        const pn = c.phoneNumber ? (String(c.phoneNumber).includes('@') ? c.phoneNumber : `${c.phoneNumber}@s.whatsapp.net`) : null;
        relacionar(c.id, pn);
        relacionar(c.id, c.lid);
        const guardado = c.name; // nombre de la agenda: gana sobre el que se puso la otra persona
        for (const jid of [c.id, pn, c.lid]) nombrar(jid, guardado || c.verifiedName || c.notify, Boolean(guardado));
      }
    },
    chats(lista = []) {
      for (const c of lista) {
        relacionar(c.id, c.pnJid);
        relacionar(c.id, c.lidJid);
        chat(c.id, Number(c.unreadCount) > 0);
      }
    },
    mensajes(lista = []) {
      for (const m of lista) {
        const jid = m.key?.remoteJid;
        relacionar(jid, m.key?.remoteJidAlt);
        relacionar(m.key?.participant, m.key?.participantAlt);
        const entrante = !m.key?.fromMe;
        chat(jid, entrante);
        if (entrante) nombrar(m.key?.participant || jid, m.pushName);
      }
    },
    mapeos(lista = []) {
      for (const { lid, pn } of lista) if (lid && pn) lidAPn.set(usuario(lid), usuario(pn));
    },
    grupos(lista = []) {
      grupos = lista;
    },
    conteo() {
      return { chats: chats.size, grupos: grupos.length };
    },

    /**
     * @param {string[]} propios - jids de la cuenta escaneada (no se listan).
     * @param {(lid: string) => Promise<string|null>} [buscarPn] - mapeo lid→número de Baileys.
     */
    async resultado(propios = [], buscarPn) {
      const numeroDe = async (jid, alterno) => {
        if (esPn(jid)) return usuario(jid);
        if (alterno) return usuario(alterno);
        if (!esLid(jid)) return null;
        const conocido = lidAPn.get(usuario(jid));
        if (conocido) return conocido;
        const pn = await buscarPn?.(`${usuario(jid)}@lid`).catch(() => null);
        return pn ? usuario(pn) : null;
      };

      const excluidos = new Set();
      for (const jid of propios.filter(Boolean)) {
        excluidos.add(usuario(jid));
        const n = await numeroDe(jid);
        if (n) excluidos.add(n);
      }

      const salida = new Map();
      const ocultos = new Set();
      const agregar = (telefono, idOriginal) => {
        if (excluidos.has(telefono) || !/^\d{8,15}$/.test(telefono)) return null;
        let fila = salida.get(telefono);
        if (!fila) {
          fila = { telefono, nombre: '', chat: false, escribio: false, grupos: [], colombiano: esCelularColombiano(telefono) };
          salida.set(telefono, fila);
        }
        fila.nombre ||= nombres.get(telefono) || nombres.get(idOriginal) || '';
        return fila;
      };

      for (const [id, { jid, escribio }] of chats) {
        if (excluidos.has(id)) continue;
        const telefono = await numeroDe(jid);
        if (!telefono) { ocultos.add(id); continue; }
        const fila = agregar(telefono, id);
        if (!fila) continue;
        fila.chat = true;
        fila.escribio ||= escribio;
      }

      for (const g of grupos) {
        for (const p of g.participants || []) {
          const id = usuario(p.id);
          if (excluidos.has(id)) continue;
          const telefono = await numeroDe(p.id, p.phoneNumber);
          if (!telefono) { ocultos.add(id); continue; }
          const fila = agregar(telefono, id);
          if (fila && g.subject && !fila.grupos.includes(g.subject)) fila.grupos.push(g.subject);
        }
      }

      const contactos = [...salida.values()].sort((a, b) => Number(b.escribio) - Number(a.escribio) || (a.nombre || a.telefono).localeCompare(b.nombre || b.telefono, 'es'));
      return { contactos, sinNumero: ocultos.size };
    },
  };
}

// ==================== SESIÓN CON WHATSAPP ====================

const sesiones = new Map(); // clienteId → sesión en curso o con resultado

const activa = (s) => Boolean(s) && !['listo', 'error'].includes(s.fase);

/** Cierra la conexión, desvincula el dispositivo y borra las credenciales. */
async function cerrar(sesion) {
  sesion.cerrada = true;
  clearTimeout(sesion.limite);
  clearInterval(sesion.vigia);
  const { sock, dir } = sesion;
  sesion.sock = null;
  sesion.qr = null;
  if (sock) {
    try {
      if (sesion.vinculado) await sock.logout();
      else sock.end(undefined);
    } catch {
      sock.end(undefined);
    }
  }
  // Con una pausa: Baileys puede tener escrituras de credenciales todavía en curso.
  if (dir) setTimeout(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }, () => {}), 3000);
}

async function fallar(sesion, mensaje) {
  if (sesion.cerrada) return;
  sesion.fase = 'error';
  sesion.error = mensaje;
  sesion.recolector = null;
  await cerrar(sesion);
}

async function terminar(sesion) {
  if (sesion.terminando || sesion.cerrada) return;
  sesion.terminando = true;
  try {
    const { sock, recolector } = sesion;
    const propios = [sock?.user?.id, sock?.user?.lid];
    sesion.resultado = await recolector.resultado(propios, (lid) => sock.signalRepository.lidMapping.getPNForLID(lid));
    await cerrar(sesion);
    sesion.recolector = null;
    sesion.fase = 'listo';
    sesion.expira = setTimeout(() => {
      if (sesiones.get(sesion.clienteId) === sesion) sesiones.delete(sesion.clienteId);
    }, MINUTOS_RESULTADO * 60_000);
    sesion.expira.unref();
  } catch (err) {
    console.error('[captura-qr] al armar la lista:', err.message);
    await fallar(sesion, 'No se pudo armar la lista. Intenta de nuevo.');
  }
}

async function leerGrupos(sesion) {
  try {
    const grupos = await sesion.sock.groupFetchAllParticipating();
    sesion.recolector?.grupos(Object.values(grupos));
  } catch (err) {
    console.warn('[captura-qr] no se pudieron leer los grupos:', err.message);
    sesion.avisoGrupos = 'WhatsApp no entregó los grupos en este intento.';
  }
  sesion.gruposListos = true;
}

async function conectar(sesion, libs) {
  const { baileys, QRCode, pino } = libs;
  const { state, saveCreds } = await baileys.useMultiFileAuthState(sesion.dir);
  if (sesion.cerrada) return;

  const sock = baileys.default({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: baileys.Browsers.macOS('Desktop'), // necesario para recibir el historial de chats
    syncFullHistory: true,
    markOnlineOnConnect: false, // el teléfono sigue recibiendo sus notificaciones
  });
  sesion.sock = sock;

  const anotar = (metodo, datos) => {
    sesion.recolector?.[metodo](datos);
    sesion.ultimoDato = Date.now();
  };

  sock.ev.on('creds.update', () => { if (!sesion.cerrada) saveCreds().catch(() => {}); });
  sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, progress }) => {
    anotar('mapeos', lidPnMappings || []);
    anotar('contactos', contacts);
    anotar('chats', chats);
    anotar('mensajes', messages);
    if (typeof progress === 'number') sesion.progreso = Math.max(sesion.progreso, progress);
  });
  sock.ev.on('contacts.upsert', (lista) => anotar('contactos', lista));
  sock.ev.on('contacts.update', (lista) => anotar('contactos', lista));
  sock.ev.on('chats.upsert', (lista) => anotar('chats', lista));
  sock.ev.on('messages.upsert', ({ messages }) => anotar('mensajes', messages));
  sock.ev.on('lid-mapping.update', (m) => anotar('mapeos', [m]));

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (sesion.cerrada || sesion.sock !== sock) return;
    if (qr) {
      const imagen = await QRCode.toDataURL(qr, { margin: 2, width: 280 });
      if (!sesion.cerrada && !sesion.vinculado) {
        sesion.qr = imagen;
        sesion.fase = 'qr';
      }
    }
    if (connection === 'open') {
      sesion.vinculado = true;
      sesion.qr = null;
      sesion.fase = 'leyendo';
      sesion.abierta ||= Date.now();
      sesion.ultimoDato = Date.now();
      clearTimeout(sesion.limite);
      sesion.limite = setTimeout(() => terminar(sesion), MS_LECTURA_MAX);
      clearInterval(sesion.vigia);
      sesion.vigia = setInterval(() => {
        const silencio = sesion.progreso >= 100 ? MS_SILENCIO_COMPLETO : MS_SILENCIO;
        if (sesion.gruposListos && Date.now() - sesion.abierta > MS_LECTURA_MIN && Date.now() - sesion.ultimoDato > silencio) terminar(sesion);
      }, 2000);
      leerGrupos(sesion);
    }
    if (connection === 'close') {
      const codigo = lastDisconnect?.error?.output?.statusCode;
      if (codigo === baileys.DisconnectReason.loggedOut) {
        fallar(sesion, 'WhatsApp cerró la sesión. Vuelve a intentarlo.');
        return;
      }
      // Tras escanear, WhatsApp corta y hay que reconectar (restartRequired).
      if (codigo !== baileys.DisconnectReason.restartRequired) sesion.reintentos += 1;
      else sesion.vinculado = true;
      if (sesion.reintentos > 3) {
        fallar(sesion, sesion.vinculado ? 'Se perdió la conexión con WhatsApp. Intenta de nuevo.' : 'El código QR venció. Genera uno nuevo.');
        return;
      }
      conectar(sesion, libs).catch((err) => {
        console.error('[captura-qr] al reconectar:', err.message);
        fallar(sesion, 'No se pudo conectar con WhatsApp. Intenta de nuevo.');
      });
    }
  });
}

async function iniciar(clienteId) {
  const sesion = {
    clienteId,
    fase: 'conectando',
    qr: null,
    progreso: 0,
    reintentos: 0,
    recolector: crearRecolector(),
    dir: fs.mkdtempSync(path.join(os.tmpdir(), PREFIJO_DIR)),
  };
  sesiones.set(clienteId, sesion);
  sesion.limite = setTimeout(() => fallar(sesion, 'No se escaneó el código a tiempo. Genera uno nuevo.'), MS_ESCANEAR);

  try {
    // Carga diferida: si la librería falla, el resto de la app sigue funcionando.
    const [baileys, qrcode, pino] = await Promise.all([import('@whiskeysockets/baileys'), import('qrcode'), import('pino')]);
    await conectar(sesion, { baileys, QRCode: qrcode.default, pino: pino.default });
  } catch (err) {
    console.error('[captura-qr] al iniciar:', err.message);
    await fallar(sesion, 'No se pudo conectar con WhatsApp. Intenta de nuevo.');
  }
}

// ==================== ROUTER (sesión del panel) ====================

export function crearRouterCapturaQr({ clienteActual }) {
  const router = express.Router();

  router.use((req, res, next) => {
    const cliente = clienteActual(req);
    if (!puedeCapturarQr(cliente)) {
      return res.status(403).json({ error: 'La captura de contactos no está activa para tu cuenta.' });
    }
    req.clienteQr = cliente;
    next();
  });

  router.post('/iniciar', async (req, res) => {
    if (req.body?.acepta !== true) {
      return res.status(400).json({ error: 'Para continuar debes aceptar el aviso de riesgo' });
    }
    const id = req.clienteQr.id;
    const previa = sesiones.get(id);
    if (activa(previa)) return res.status(409).json({ error: 'Ya tienes una captura en curso' });
    if ([...sesiones.values()].filter(activa).length >= MAX_SESIONES_ACTIVAS) {
      return res.status(429).json({ error: 'Hay otras capturas en curso. Intenta en unos minutos.' });
    }
    clearTimeout(previa?.expira);
    console.log(`[captura-qr] cliente ${id} aceptó el aviso e inició una captura`);
    iniciar(id);
    res.status(202).json({ ok: true });
  });

  router.get('/estado', (req, res) => {
    const s = sesiones.get(req.clienteQr.id);
    if (!s) return res.json({ fase: 'inactiva' });
    res.json({
      fase: s.fase,
      qr: s.qr,
      progreso: s.progreso,
      conteo: s.recolector?.conteo() || null,
      error: s.error || null,
      aviso: s.avisoGrupos || null,
    });
  });

  router.get('/resultado', (req, res) => {
    const s = sesiones.get(req.clienteQr.id);
    if (s?.fase !== 'listo') return res.status(404).json({ error: 'No hay una lista disponible. Haz una captura nueva.' });
    res.json(s.resultado);
  });

  router.post('/agregar', (req, res) => {
    const s = sesiones.get(req.clienteQr.id);
    if (s?.fase !== 'listo') return res.status(404).json({ error: 'La lista ya no está disponible. Haz una captura nueva.' });
    const pedidos = new Set(Array.isArray(req.body?.telefonos) ? req.body.telefonos.map(String) : []);
    const filas = s.resultado.contactos.filter((c) => pedidos.has(c.telefono) && c.colombiano);
    if (filas.length === 0) return res.status(400).json({ error: 'Marca al menos un número colombiano' });

    const existe = db.prepare('SELECT 1 FROM contactos WHERE cliente_id = ? AND telefono = ?');
    const guardar = db.prepare(
      `INSERT INTO contactos (telefono, nombre, cliente_id) VALUES (?, ?, ?)
       ON CONFLICT(cliente_id, telefono) DO UPDATE SET nombre = COALESCE(NULLIF(contactos.nombre, ''), excluded.nombre)`
    );
    let agregados = 0;
    db.exec('BEGIN');
    try {
      for (const f of filas) {
        if (!existe.get(req.clienteQr.id, f.telefono)) agregados += 1;
        guardar.run(f.telefono, f.nombre || null, req.clienteQr.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    res.json({ agregados, ya_estaban: filas.length - agregados });
  });

  router.post('/cancelar', async (req, res) => {
    const s = sesiones.get(req.clienteQr.id);
    if (s) {
      sesiones.delete(req.clienteQr.id);
      clearTimeout(s.expira);
      await cerrar(s);
    }
    res.json({ ok: true });
  });

  return router;
}
