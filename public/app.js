// Estado en memoria del frontend (sin framework — proyecto chico a propósito).
let contactos = [];
const seleccionados = new Set();
let parametros = []; // [{ tipo: 'fijo'|'nombre'|'variable', valor: '', clave: '' }]

// Empresas creadas desde el panel admin — cada una tiene su propio espacio de
// contactos/campañas (ver sección EMPRESAS más abajo); estas pestañas de acá
// arriba (Contactos/Nueva campaña) siempre operan sobre la cuenta logueada.
let empresas = [];
let esClienteAdmin = false; // seteado en cargarConfig() — gatea la gestión de números en Webhook
let misCreditos = null; // { creditos, costos: {MARKETING,UTILITY,AUTHENTICATION}, movimientos } — null si no aplica (admin o cliente con plan)
let misPlan = null; // { plan, mediosDisponibles, mediosLibres, contactosQueEntran: {MARKETING,UTILITY,AUTHENTICATION} } — null si no aplica
let planesAdminCache = []; // catálogo de planes, para el panel admin
// Línea única de ventas/soporte (+57 312 3736062). El server la manda en
// /api/config; esto es solo el respaldo si la config todavía no cargó.
const CONTACTO_WHATSAPP_RESPALDO = '573123736062';
let contactoWhatsappAdmin = CONTACTO_WHATSAPP_RESPALDO; // seteado en cargarConfig() — todos los botones wa.me
let clienteConfig = null; // { email, nombre_negocio, ... } de /api/config — para firmar los mensajes de WhatsApp

/** Agrega al mensaje quién escribe (negocio y correo), si ya sabemos. */
function firmaCliente() {
  if (!clienteConfig) return '';
  const partes = [clienteConfig.nombre_negocio, clienteConfig.email].filter(Boolean);
  return partes.length ? `\n\nMi cuenta: ${partes.join(' · ')}` : '';
}

/** Link wa.me a la línea de ventas/soporte con el mensaje ya escrito (más la firma del cliente). */
function linkWhatsapp(texto) {
  return `https://wa.me/${contactoWhatsappAdmin}?text=${encodeURIComponent(texto + firmaCliente())}`;
}
let refrescoSaldoProgramado = null;

// ==================== SESIÓN ====================
// Cualquier fetch que devuelva 401 (sesión vencida o cerrada en otra
// pestaña) manda directo al login, sin tener que agregar el chequeo en
// cada llamada del archivo.

const fetchOriginal = window.fetch.bind(window);
window.fetch = async (...args) => {
  const res = await fetchOriginal(...args);
  if (res.status === 401) {
    window.location.href = '/login.html';
  }
  return res;
};

document.getElementById('btnLogout').addEventListener('click', async () => {
  await fetchOriginal('/api/auth/logout', { method: 'POST' });
  window.location.href = '/login.html';
});

// ==================== TEMA (claro/oscuro) ====================
// El oscuro (marca "Daemon Leads") es el default del panel — el botón
// permite pasar a claro para quien lo prefiera, y lo recuerda en
// localStorage.

const THEME_KEY = 'wa-broadcast-theme';

function aplicarTema(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
}

function temaActualEfectivo() {
  const guardado = localStorage.getItem(THEME_KEY);
  return guardado === 'light' ? 'light' : 'dark';
}

aplicarTema(temaActualEfectivo());

document.getElementById('btnTheme').addEventListener('click', () => {
  const siguiente = temaActualEfectivo() === 'dark' ? 'light' : 'dark';
  localStorage.setItem(THEME_KEY, siguiente);
  aplicarTema(siguiente);
});

// ==================== TABS ====================

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'campana') {
      document.getElementById('campanaContactosCount').textContent = seleccionados.size;
      document.getElementById('alertContactosCampana').classList.toggle('alert-empty', seleccionados.size === 0);
      actualizarEstimadoCreditos();
    }
    if (btn.dataset.tab === 'empresas') {
      cargarEmpresas();
      cargarPlanesAdminCache().then(() => cargarClientesIndependientes());
      cargarConfigCreditos();
    }
    if (btn.dataset.tab === 'historial') {
      abrirHistorial();
    }
    if (btn.dataset.tab === 'encuestas') {
      cargarEncuestas();
    }
    if (btn.dataset.tab === 'send-beta') {
      iniciarSendBeta();
    }
    if (btn.dataset.tab === 'leads') {
      cargarLeads();
    }
    if (btn.dataset.tab === 'webhook') {
      cargarConversaciones();
      if (esClienteAdmin) cargarNumeros();
    }
    if (btn.dataset.tab === 'plantillas') {
      cargarMisPlantillas();
    }
    if (btn.dataset.tab === 'solicitudes-admin') {
      cargarSolicitudesAdmin();
    }
    if (btn.dataset.tab === 'api') {
      cargarLlavesApi();
    }
  });
});

// ==================== CONFIG / CONECTAR WHATSAPP ====================

/**
 * Carga /api/config, que además de la info de webhook trae el estado
 * del cliente logueado. Si todavía no conectó su WhatsApp Business,
 * muestra la pantalla "Conectar WhatsApp" en vez de las pestañas
 * normales, y devuelve `false` para que el resto del INIT no arranque
 * (no tiene sentido cargar contactos/conversaciones de un cliente que
 * todavía no tiene número).
 */
async function cargarConfig() {
  const badge = document.getElementById('configBadge');
  try {
    const res = await fetch('/api/config');
    const data = await res.json();

    datosFacebookApp = { appId: data.facebookAppId, configId: data.facebookEmbeddedConfigId };
    contactoWhatsappAdmin = data.contactoWhatsapp || CONTACTO_WHATSAPP_RESPALDO;
    clienteConfig = data.cliente;
    configurarBotonNumeroPersonalizado();
    esClienteAdmin = Boolean(data.cliente.es_admin);

    // El plan (y los créditos) no dependen de tener un número conectado —
    // el admin puede asignar el plan antes de asignar el número — así que
    // se cargan siempre para un cliente independiente, incluso en la rama
    // de abajo donde el panel completo todavía no se muestra.
    if (!esClienteAdmin) {
      await cargarMiPlan();
      if (!misPlan?.aplica) await cargarMisCreditos();
      // Ni plan ni saldo de créditos: no puede mandar nada todavía — le
      // ofrecemos la landing de planes (/planes.html) para que elija uno.
      const sinNadaConQueEnviar = !misPlan?.aplica && (!misCreditos?.aplica || misCreditos.creditos <= 0);
      document.getElementById('cardVerPlanes').classList.toggle('hidden', !sinNadaConQueEnviar);
      document.getElementById('linkActivarPlan').href = linkWhatsapp('Hola, quiero activar un plan de Daemon Leads para empezar a enviar campañas. ¿Qué plan me recomiendas?');
      iniciarGuia(data.cliente.estado === 'conectado');
    }

    if (data.cliente.estado !== 'conectado') {
      // Todavía no tiene número asignado — igual puede pedir plantillas (el
      // admin le asigna uno de los suyos cuando la aprueba), así que no lo
      // bloqueamos del todo: dejamos solo la pestaña "Plantillas" visible en
      // vez de la pantalla completa de "Conectar WhatsApp".
      await prepararBotonConectar('btnConectarWhatsApp', () => window.location.reload());
      document.getElementById('navTabs').classList.remove('hidden');
      document.getElementById('appMain').classList.remove('hidden');
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('hidden', b.dataset.tab !== 'plantillas'));
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      document.querySelector('[data-tab="plantillas"]').classList.add('active');
      document.getElementById('tab-plantillas').classList.add('active');
      document.getElementById('avisoConectarPlantillas').classList.remove('hidden');
      cargarMisPlantillas();
      return false;
    }

    if (data.cliente.direct_send) {
      document.getElementById('tabBtnSendBeta').classList.remove('hidden');
    }

    if (data.cliente.es_admin) {
      document.getElementById('tabBtnEmpresas').classList.remove('hidden');
      document.getElementById('tabBtnSolicitudes').classList.remove('hidden');
      document.getElementById('tabBtnLeads').classList.remove('hidden');
      document.getElementById('cardNumerosAdmin').classList.remove('hidden');
      document.getElementById('cardConfigWebhook').classList.remove('hidden');
      await prepararBotonConectar('btnAgregarNumero', () => {
        window.location.reload();
      });
    } else {
      // Un cliente independiente no gestiona números acá (eso lo hace el
      // admin desde Empresas > Empresas independientes) — solo ve, de
      // forma informativa, cuál le quedó asignado.
      document.getElementById('cardNumeroAsignado').classList.remove('hidden');
      const numeroActual = data.miNumero?.etiqueta || data.miNumero?.phone_number_id || 'Sin asignar';
      document.getElementById('miNumeroValor').textContent = numeroActual;
      document.getElementById('linkCambiarNumero').href = linkWhatsapp(`Hola, quiero cambiar el número de WhatsApp asignado a mi cuenta (actual: ${numeroActual}).`);
    }

    if (data.whatsappConfigured) {
      badge.textContent = 'WhatsApp configurado ✓';
      badge.className = 'badge badge-ok';
    } else {
      badge.textContent = '⚠️ Falta configurar .env';
      badge.className = 'badge badge-error';
    }

    document.getElementById('webhookUrl').textContent = `${window.location.origin}/webhook`;

    const tokenBadge = document.getElementById('webhookTokenBadge');
    if (data.webhookVerifyTokenConfigured) {
      tokenBadge.textContent = 'Configurado ✓';
      tokenBadge.className = 'badge badge-ok';
    } else {
      tokenBadge.textContent = 'Falta WHATSAPP_VERIFY_TOKEN en .env';
      tokenBadge.className = 'badge badge-error';
    }

    const firmaBadge = document.getElementById('webhookFirmaBadge');
    if (data.webhookSignatureConfigured) {
      firmaBadge.textContent = 'Activa ✓';
      firmaBadge.className = 'badge badge-ok';
    } else {
      firmaBadge.textContent = 'Sin validar (opcional)';
      firmaBadge.className = 'badge badge-muted';
    }
    renumerarPasosCampana();
    return true;
  } catch {
    badge.textContent = 'No se pudo conectar al servidor';
    badge.className = 'badge badge-error';
    return false;
  }
}

/** Los pasos de "Nueva campaña" (1. Plantilla, 2. Parámetros, …) están
 * numerados a mano en el HTML — si algún paso queda oculto (ej. el de
 * "Plan" para admin, o para un cliente con plan que ya no lo necesita ver),
 * hay que renumerar los que quedan visibles para no dejar un salto. */
function renumerarPasosCampana() {
  const tarjetas = document.querySelectorAll('#tab-campana > .card, #tab-campana > #bloqueCreditosCampana');
  let n = 1;
  tarjetas.forEach((tarjeta) => {
    if (tarjeta.classList.contains('hidden') || tarjeta.classList.contains('send-bar-card')) return;
    const badge = tarjeta.querySelector('.section-header-badge');
    if (badge) badge.textContent = n++;
  });
}

// Desde "Plantillas" (cuando todavía no hay número asignado), un cliente que
// ya tiene su propia cuenta de WhatsApp Business puede igual conectarla acá.
document.getElementById('btnConectarDesdePlantillas')?.addEventListener('click', () => {
  document.getElementById('navTabs').classList.add('hidden');
  document.getElementById('appMain').classList.add('hidden');
  document.getElementById('pantallaConectar').classList.remove('hidden');
});

// ---- Embedded Signup (popup de Meta para conectar WhatsApp Business) ----

let datosFacebookApp = null; // { appId, configId }, viene de /api/config
let datosEmbeddedSignup = null; // { waba_id, phone_number_id }, llega por postMessage

window.addEventListener('message', (event) => {
  if (typeof event.origin !== 'string' || !event.origin.endsWith('.facebook.com')) return;
  try {
    const data = JSON.parse(event.data);
    if (data.type === 'WA_EMBEDDED_SIGNUP' && data.event === 'FINISH') {
      datosEmbeddedSignup = data.data;
    }
  } catch {
    // Meta manda otros mensajes por este mismo canal que no son JSON (heartbeats, etc.) — se ignoran.
  }
});

function cargarSdkFacebook(appId) {
  return new Promise((resolve) => {
    if (window.FB) return resolve();
    window.fbAsyncInit = () => {
      FB.init({ appId, xfbml: false, version: 'v20.0' });
      resolve();
    };
    const script = document.createElement('script');
    script.src = 'https://connect.facebook.net/es_LA/sdk.js';
    script.async = true;
    script.defer = true;
    document.body.appendChild(script);
  });
}

/**
 * Cablea un botón (el de la pantalla inicial "Conectar WhatsApp" o el de
 * "+ Agregar número" en Configuración) al popup de Embedded Signup de
 * Meta. Ambos comparten la misma lógica: abrir el popup, juntar
 * {code, waba_id, phone_number_id} y mandarlo al backend. `onSuccess` es
 * lo único que cambia según desde dónde se llame.
 */
async function prepararBotonConectar(btnId, onSuccess) {
  const btn = document.getElementById(btnId);
  if (!btn) return; // el botón de agregar número solo existe si ya pasamos la pantalla inicial

  const boxId = btnId === 'btnConectarWhatsApp' ? 'conectarResultado' : 'numerosResultado';
  const box = document.getElementById(boxId);
  const { appId, configId } = datosFacebookApp || {};

  if (!appId || !configId) {
    box.classList.remove('hidden');
    box.classList.add('error');
    box.textContent = 'Falta configurar FACEBOOK_APP_ID / FACEBOOK_EMBEDDED_CONFIG_ID en el servidor.';
    btn.disabled = true;
    return;
  }

  await cargarSdkFacebook(appId);

  btn.addEventListener('click', () => {
    box.classList.add('hidden');
    box.classList.remove('error', 'ok');
    btn.disabled = true;
    btn.classList.add('is-loading');
    datosEmbeddedSignup = null;

    // El SDK de Facebook valida en runtime que este callback sea una
    // función común (no async) — un callback `async` tira "Expression is
    // of type asyncfunction, not function" antes de llegar a ejecutarlo.
    // Por eso acá adentro se llama a una función async aparte en vez de
    // marcar este callback como async directamente.
    FB.login(
      (response) => {
        const code = response.authResponse?.code;
        if (!code || !datosEmbeddedSignup?.waba_id || !datosEmbeddedSignup?.phone_number_id) {
          btn.disabled = false;
          btn.classList.remove('is-loading');
          if (response.status !== 'unknown') {
            box.classList.remove('hidden');
            box.classList.add('error');
            box.textContent = 'No se completó la conexión con WhatsApp. Prueba de nuevo.';
          }
          return;
        }

        (async () => {
          try {
            const res = await fetch('/api/clientes/whatsapp/conectar', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                code,
                waba_id: datosEmbeddedSignup.waba_id,
                phone_number_id: datosEmbeddedSignup.phone_number_id,
              }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'No se pudo conectar WhatsApp');
            onSuccess();
          } catch (err) {
            btn.disabled = false;
            btn.classList.remove('is-loading');
            box.classList.remove('hidden');
            box.classList.add('error');
            box.textContent = err.message;
          }
        })();
      },
      {
        config_id: configId,
        response_type: 'code',
        override_default_response_type: true,
        extras: { sessionInfoVersion: 3 },
      }
    );
  });
}

// ---- Selector de número activo (Configuración > pestaña Webhook) ----

async function cargarNumeros() {
  const cont = document.getElementById('listaNumeros');
  if (!cont) return;

  const res = await fetch('/api/whatsapp/numeros');
  const data = await res.json();

  if (!data.numeros || data.numeros.length === 0) {
    cont.innerHTML = '<div class="empty-state">Todavía no conectaste ningún número.</div>';
    return;
  }

  cont.innerHTML = '';
  data.numeros.forEach((n) => {
    const row = document.createElement('div');
    row.className = 'numero-row' + (n.activo ? ' numero-activo' : '');
    row.innerHTML = `
      <div>
        <strong>${n.etiqueta || n.phone_number_id}</strong>
        ${n.etiqueta ? `<span class="muted">· ${n.phone_number_id}</span>` : ''}
      </div>
      ${n.activo
        ? '<span class="badge badge-ok">Activo ✓</span>'
        : `<button type="button" class="btn btn-sm btn-outline" data-activar="${n.id}">Usar este número</button>`}
    `;
    cont.appendChild(row);
  });

  cont.querySelectorAll('[data-activar]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Activando…';
      try {
        const res = await fetch(`/api/whatsapp/numeros/${btn.dataset.activar}/activar`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'No se pudo activar el número');
        await cargarNumeros();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = 'Usar este número';
        alert(err.message);
      }
    });
  });
}

const formNumeroManual = document.getElementById('formNumeroManual');
if (formNumeroManual) {
  formNumeroManual.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('inputNumeroManual');
    const btn = formNumeroManual.querySelector('button[type="submit"]');
    const box = document.getElementById('numerosResultado');

    btn.disabled = true;
    box.classList.add('hidden');
    box.classList.remove('error', 'ok');

    try {
      const res = await fetch('/api/whatsapp/numeros/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone_number_id: input.value.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'No se pudo agregar el número');
      input.value = '';
      await cargarNumeros();
    } catch (err) {
      box.classList.remove('hidden');
      box.classList.add('error');
      box.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

// ==================== CONTACTOS ====================

async function cargarContactos() {
  const res = await fetch('/api/contactos');
  const data = await res.json();
  contactos = Array.isArray(data.contactos) ? data.contactos : [];
  renderContactos();
  actualizarGuia();
}

const ICONO_ELIMINAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2L4 6" /></svg>';
const ICONO_VER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z" /><circle cx="12" cy="12" r="3" /></svg>';
const ICONO_CONTACTOS_VACIO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /></svg>';

/**
 * Convierte lo guardado (UTC, formato SQL 'YYYY-MM-DD HH:MM:SS') a la hora
 * LOCAL que espera un input datetime-local — la misma que muestra la tabla
 * (`formatearFechaHora`), para que el campo editable y la columna no se
 * contradigan.
 */
function aInputDatetimeLocal(valor) {
  const fecha = parsearFechaUtc(valor);
  if (!fecha) return '';
  return `${fecha.getFullYear()}-${dosDigitos(fecha.getMonth() + 1)}-${dosDigitos(fecha.getDate())}T${dosDigitos(fecha.getHours())}:${dosDigitos(fecha.getMinutes())}`;
}

/** Hasta `max` teléfonos separados por coma, y «y N más» si hay más. */
function listaCorta(items, max = 5) {
  if (items.length <= max) return items.join(', ');
  return `${items.slice(0, max).join(', ')} y ${items.length - max} más`;
}

/**
 * Texto de resultado de una importación de contactos, incluyendo qué pasó
 * con la columna de fecha de envío (si el archivo la traía): cuántos quedan
 * programados, y avisos de las fechas que no se entendieron o ya pasaron.
 */
function textoResumenImportacion(data) {
  let texto = `Importados: ${data.importados} de ${data.total_filas} filas.`;
  if (data.invalidos.length > 0) {
    texto += `\nNúmeros inválidos (omitidos): ${data.invalidos.join(', ')}`;
  }

  const f = data.fechas;
  if (f && f.futuras === 0 && f.invalidas.length === 0 && f.pasadas.length === 0) {
    texto += '\nFecha de envío individual: el archivo no trajo fechas (columna fecha_envio vacía o ausente). Estos contactos no se pueden usar con "Fecha individual por contacto" hasta que les pongas una fecha; con envío inmediato o fecha común no importa.';
  }
  if (f && (f.futuras > 0 || f.invalidas.length > 0 || f.pasadas.length > 0)) {
    texto += `\nFecha de envío individual: ✓ ${f.futuras} con fecha programada · ${f.sin_fecha} sin fecha en el archivo (si ya tenían una fecha, se conserva).`;
    if (f.invalidas.length > 0) {
      texto += `\n⚠ ${f.invalidas.length} con una fecha que no se entendió (no se cambió su fecha anterior): ${listaCorta(f.invalidas.map((i) => `${i.telefono} → "${i.valor}"`), 3)}. Usa por ejemplo 25/10/2026 9:00.`;
    }
    if (f.pasadas.length > 0) {
      texto += `\n⚠ ${f.pasadas.length} con una fecha que ya pasó: en "Fecha individual por contacto" se enviarían de inmediato (${listaCorta(f.pasadas.map((p) => p.telefono))}).`;
    }
  }
  return texto;
}

/**
 * Aviso para el cuadro de confirmación del modo "Fecha individual por
 * contacto": cuántos de los contactos elegidos no tienen fecha propia (se
 * omiten) o la tienen en el pasado (se mandan ya). Vacío si no hay nada que avisar.
 */
function avisoFechasIndividuales(contactosElegidos) {
  const ahora = Date.now();
  const sinFecha = contactosElegidos.filter((c) => !c.fecha_recordatorio).length;
  const pasadas = contactosElegidos.filter((c) => {
    const fecha = parsearFechaUtc(c.fecha_recordatorio);
    return fecha && fecha.getTime() <= ahora;
  }).length;
  let aviso = '';
  if (sinFecha > 0) aviso += `\n\n⚠ ${sinFecha} contacto(s) no tienen fecha de envío propia y se van a omitir.`;
  if (pasadas > 0) aviso += `${sinFecha > 0 ? '\n' : '\n\n'}⚠ ${pasadas} contacto(s) tienen una fecha que ya pasó y se enviarán ahora mismo.`;
  return aviso;
}

const ICONO_RELOJ = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>';
const ICONO_ALERTA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01" /><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /></svg>';
const ICONO_VACIO_FECHA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M8 12h8" /></svg>';

/** Etiqueta de estado de la fecha de envío individual (icono + texto, no solo color). */
function htmlBadgeFecha(contacto) {
  const estado = estadoFechaContacto(contacto);
  if (estado === 'sin') {
    return `<span class="fecha-badge fecha-badge-sin" title="Sin fecha propia: se omite si activas 'Fecha individual por contacto'">${ICONO_VACIO_FECHA} Sin fecha</span>`;
  }
  const cuando = formatearFechaHora(contacto.fecha_recordatorio);
  if (estado === 'vencida') {
    return `<span class="fecha-badge fecha-badge-vencida" title="Esta fecha ya pasó: con 'Fecha individual por contacto' se enviaría ahora mismo">${ICONO_ALERTA} Vencida · ${cuando}</span>`;
  }
  return `<span class="fecha-badge fecha-badge-ok">${ICONO_RELOJ} Programada · ${cuando}</span>`;
}

// Filtro de la lista de contactos por estado de su fecha: 'todos' | 'futura' | 'vencida' | 'sin'.
let filtroFechaContactos = 'todos';

const ETIQUETAS_FILTRO_FECHA = [
  ['todos', 'Todos'],
  ['futura', 'Con fecha'],
  ['vencida', 'Vencidas'],
  ['sin', 'Sin fecha'],
];

/** Resumen "N con fecha · M sin fecha · K vencidas" + chips para filtrar (solo si hay contactos). */
function pintarResumenFechasContactos() {
  const resumen = document.getElementById('resumenFechasContactos');
  const chips = document.getElementById('chipsFiltroFecha');
  if (contactos.length === 0) {
    resumen.classList.add('hidden');
    chips.classList.add('hidden');
    return;
  }
  const conteo = conteoFechas(contactos);
  resumen.classList.remove('hidden');
  chips.classList.remove('hidden');
  resumen.innerHTML = `
    <span class="fecha-badge fecha-badge-ok">${ICONO_RELOJ} ${conteo.futura} con fecha</span>
    <span class="fecha-badge fecha-badge-vencida">${ICONO_ALERTA} ${conteo.vencida} vencidas</span>
    <span class="fecha-badge fecha-badge-sin">${ICONO_VACIO_FECHA} ${conteo.sin} sin fecha</span>
    <button type="button" class="btn btn-sm btn-outline" id="btnSeleccionarConFecha">Seleccionar solo los que tienen fecha</button>
  `;
  chips.innerHTML = ETIQUETAS_FILTRO_FECHA.map(([clave, texto]) => {
    const n = clave === 'todos' ? contactos.length : conteo[clave];
    return `<button type="button" class="chip-filtro${filtroFechaContactos === clave ? ' activo' : ''}" data-filtro-fecha="${clave}" aria-pressed="${filtroFechaContactos === clave}">${texto} (${n})</button>`;
  }).join('');
  chips.querySelectorAll('[data-filtro-fecha]').forEach((btn) => {
    btn.addEventListener('click', () => {
      filtroFechaContactos = btn.dataset.filtroFecha;
      renderContactos();
    });
  });
  document.getElementById('btnSeleccionarConFecha').addEventListener('click', () => {
    seleccionados.clear();
    contactos.filter((c) => estadoFechaContacto(c) !== 'sin').forEach((c) => seleccionados.add(c.id));
    renderContactos();
  });
}

/**
 * Dibuja la tabla de contactos (checkbox, teléfono, nombre, fecha de envío
 * individual, acciones) dentro de `tbody` — la usan tanto la pestaña
 * general Contactos como los contactos de una empresa, cada una con su
 * propio array/Set/callbacks, para no duplicar este bloque de UI. Un
 * contacto en edición (`editandoId`) muestra inputs en vez de texto.
 */
function renderTablaContactos({ tbody, lista, seleccionados, editandoId, totalEl, onCambioSeleccion, onEliminar, onEditar, onCancelarEdicion, onGuardarEdicion, vacioFiltrado = false }) {
  tbody.innerHTML = '';

  if (lista.length === 0 && vacioFiltrado) {
    tbody.innerHTML = `
      <tr><td colspan="5">
        <div class="empty-state">
          <div>Ningún contacto coincide con este filtro.</div>
          <div style="margin-top: 12px;"><button type="button" class="btn btn-sm btn-outline" data-quitar-filtro>Ver todos los contactos</button></div>
        </div>
      </td></tr>
    `;
    tbody.querySelector('[data-quitar-filtro]').addEventListener('click', () => {
      filtroFechaContactos = 'todos';
      renderContactos();
    });
    if (totalEl) totalEl.textContent = 0;
    onCambioSeleccion();
    return;
  }

  if (lista.length === 0) {
    tbody.innerHTML = `
      <tr><td colspan="5">
        <div class="empty-state">
          ${ICONO_CONTACTOS_VACIO}
          <div>Todavía no has cargado contactos. Importa un CSV/Excel o agrega uno manual.</div>
          ${tbody.id === 'tablaContactos' ? `
            <div style="display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-top: 12px;">
              <button type="button" class="btn btn-sm btn-primary" data-ir-importar>Importar archivo</button>
              <button type="button" class="btn btn-sm btn-outline" data-descargar-ejemplo>Descargar ejemplo</button>
            </div>` : ''}
        </div>
      </td></tr>
    `;
    if (totalEl) totalEl.textContent = 0;
    onCambioSeleccion();
    return;
  }

  lista.forEach((c) => {
    const tr = document.createElement('tr');
    const checked = seleccionados.has(c.id) ? 'checked' : '';
    if (editandoId === c.id) {
      tr.innerHTML = `
        <td><input type="checkbox" data-id="${c.id}" ${checked} /></td>
        <td>${c.telefono}</td>
        <td><input type="text" class="edit-nombre" value="${c.nombre ? escapeHtml(c.nombre) : ''}" placeholder="Nombre" /></td>
        <td><input type="datetime-local" class="edit-fecha" value="${aInputDatetimeLocal(c.fecha_recordatorio)}" /></td>
        <td>
          <button type="button" class="btn btn-sm btn-primary" data-guardar="${c.id}">Guardar</button>
          <button type="button" class="btn btn-sm btn-outline" data-cancelar="${c.id}">Cancelar</button>
        </td>
      `;
    } else {
      tr.innerHTML = `
        <td><input type="checkbox" data-id="${c.id}" ${checked} /></td>
        <td>${c.telefono}</td>
        <td>${c.nombre ? escapeHtml(c.nombre) : '<span class="muted">(sin nombre)</span>'}</td>
        <td>${htmlBadgeFecha(c)}</td>
        <td>
          <button type="button" class="btn btn-sm btn-outline" data-editar="${c.id}">Editar</button>
          <button type="button" class="btn btn-sm btn-outline" data-del="${c.id}">${ICONO_ELIMINAR} Eliminar</button>
        </td>
      `;
    }
    tbody.appendChild(tr);
  });
  if (totalEl) totalEl.textContent = lista.length;
  onCambioSeleccion();

  tbody.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = Number(e.target.dataset.id);
      if (e.target.checked) seleccionados.add(id);
      else seleccionados.delete(id);
      onCambioSeleccion();
    });
  });
  tbody.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => onEliminar(Number(btn.dataset.del)));
  });
  tbody.querySelectorAll('[data-editar]').forEach((btn) => {
    btn.addEventListener('click', () => onEditar(Number(btn.dataset.editar)));
  });
  tbody.querySelectorAll('[data-cancelar]').forEach((btn) => {
    btn.addEventListener('click', () => onCancelarEdicion());
  });
  tbody.querySelectorAll('[data-guardar]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tr = btn.closest('tr');
      onGuardarEdicion(Number(btn.dataset.guardar), {
        nombre: tr.querySelector('.edit-nombre').value.trim(),
        fecha_recordatorio: tr.querySelector('.edit-fecha').value || null,
      });
    });
  });
}

/**
 * Dibuja la tabla de "listas guardadas" (importaciones reutilizables) — la
 * usan tanto Contactos general como los contactos de una empresa. Cada
 * importación de CSV/Excel queda acá como un grupo de ids reutilizable
 * (ver POST /api/contactos/importar), para volver a seleccionarlo sin
 * reimportar el archivo.
 */
function renderListasGuardadas({ tbody, totalEl, listas, onUsar, onEliminar }) {
  tbody.innerHTML = '';
  if (totalEl) totalEl.textContent = listas.length;

  if (listas.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4"><div class="empty-state">Todavía no hay ninguna importación guardada.</div></td></tr>`;
    return;
  }

  listas.forEach((l) => {
    const tr = document.createElement('tr');
    const notaObsoletos = l.obsoletos > 0
      ? ` <span class="muted">(${l.obsoletos} ya no existen)</span>`
      : '';
    tr.innerHTML = `
      <td>${escapeHtml(l.nombre)}</td>
      <td>${l.total}${notaObsoletos}</td>
      <td>${formatearFechaHora(l.creado_en)}</td>
      <td>
        <button type="button" class="btn btn-sm btn-outline" data-usar-lista="${l.id}"${l.total === 0 ? ' disabled' : ''}>Usar esta lista</button>
        <button type="button" class="btn btn-sm btn-outline" data-borrar-lista="${l.id}">Eliminar</button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll('[data-usar-lista]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const lista = listas.find((l) => l.id === Number(btn.dataset.usarLista));
      if (lista) onUsar(lista);
    });
  });
  tbody.querySelectorAll('[data-borrar-lista]').forEach((btn) => {
    btn.addEventListener('click', () => onEliminar(Number(btn.dataset.borrarLista)));
  });
}

/**
 * Mensaje después de "Usar esta lista": distingue entre "no quedó nada"
 * (todos los contactos de esa lista se borraron) y "quedaron algunos"
 * (se reimportó parte, o se borraron algunos sueltos).
 */
function avisarSeleccionParcial(seleccionados, guardadosEnLista) {
  if (seleccionados === 0) {
    alert('Esa lista ya no tiene contactos: se borraron después de importarla (o se reimportó el archivo). Vuelve a importar el CSV/Excel.');
  } else if (seleccionados < guardadosEnLista) {
    alert(`Se seleccionaron ${seleccionados} de ${guardadosEnLista}. Los otros ya no existen; vuelve a importar el archivo si los necesitas.`);
  }
}

let listasGuardadas = [];

async function cargarListas() {
  const res = await fetch('/api/listas');
  const data = await res.json();
  listasGuardadas = data.listas || [];
  renderListasGuardadas({
    tbody: document.getElementById('tablaListas'),
    totalEl: document.getElementById('totalListas'),
    listas: listasGuardadas,
    onUsar: async (lista) => {
      // Recargamos la tabla de contactos antes de tildar, y solo
      // seleccionamos ids que EXISTEN de verdad en la lista cargada — así
      // no queda "N seleccionados" fantasma cuando esos contactos ya se
      // borraron o se reimportaron con otro id.
      await cargarContactos();
      const cargados = new Set(contactos.map((c) => c.id));
      seleccionados.clear();
      lista.contacto_ids.forEach((id) => { if (cargados.has(id)) seleccionados.add(id); });
      renderContactos();
      const card = document.getElementById('tablaContactos').closest('.card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      avisarSeleccionParcial(seleccionados.size, lista.contacto_ids.length);
    },
    onEliminar: async (id) => {
      await fetch(`/api/listas/${id}`, { method: 'DELETE' });
      cargarListas();
    },
  });
}

/**
 * Calcula y muestra la cotización (contactos seleccionados × tarifa + IVA)
 * usando la misma tarifa que ya se configura en Historial → Tarifa —
 * la usan tanto Contactos general como la campaña de una empresa.
 * `clienteId`: null para la cuenta propia, o el id de la empresa.
 */
async function calcularYMostrarCotizacion({ contactoIds, clienteId, box, btnDescargar }) {
  if (contactoIds.length === 0) {
    alert('No hay contactos seleccionados');
    return;
  }

  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Calculando…';
  btnDescargar.classList.add('hidden');

  const qs = clienteId ? `?cliente_id=${encodeURIComponent(clienteId)}` : '';
  try {
    const res = await fetch(`/api/facturacion/config${qs}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo obtener la tarifa configurada');

    const { tarifa_por_mensaje: tarifa, moneda, iva_porcentaje: iva } = data.config;
    if (!(tarifa > 0)) {
      box.classList.add('error');
      box.textContent = 'Todavía no hay una tarifa configurada para este cliente (botón "Tarifa" en Historial, o "Configurar tarifa" aquí).';
      return;
    }

    const subtotal = contactoIds.length * tarifa;
    const ivaMonto = subtotal * (iva / 100);
    const total = subtotal + ivaMonto;

    box.classList.add('ok');
    box.textContent = `${contactoIds.length} contactos × ${formatearTarifa(tarifa, moneda)} = ${formatearMoneda(subtotal, moneda)}` +
      (iva > 0 ? `  +  IVA (${iva}%) ${formatearMoneda(ivaMonto, moneda)}` : '') +
      `  =  Total estimado: ${formatearMoneda(total, moneda)}`;

    btnDescargar.classList.remove('hidden');
    btnDescargar.onclick = () => {
      descargarPdf(
        '/api/facturacion/cotizacion.pdf',
        `cotizacion-${new Date().toISOString().slice(0, 10)}.pdf`,
        btnDescargar,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contacto_ids: contactoIds, cliente_id: clienteId || undefined }),
        }
      );
    };
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  }
}

document.getElementById('btnCotizacion').addEventListener('click', () => {
  calcularYMostrarCotizacion({
    contactoIds: Array.from(seleccionados),
    clienteId: null,
    box: document.getElementById('cotizacionResultado'),
    btnDescargar: document.getElementById('btnDescargarCotizacionPdf'),
  });
});

let editandoContactoId = null;

function renderContactos() {
  pintarResumenFechasContactos();
  const visibles = filtroFechaContactos === 'todos' ? contactos : contactos.filter((c) => estadoFechaContacto(c) === filtroFechaContactos);
  renderTablaContactos({
    tbody: document.getElementById('tablaContactos'),
    lista: visibles,
    vacioFiltrado: filtroFechaContactos !== 'todos' && contactos.length > 0,
    seleccionados,
    editandoId: editandoContactoId,
    totalEl: document.getElementById('totalContactos'),
    onCambioSeleccion: actualizarContadorSeleccion,
    onEliminar: async (id) => {
      await fetch(`/api/contactos/${id}`, { method: 'DELETE' });
      seleccionados.delete(id);
      cargarContactos();
    },
    onEditar: (id) => {
      editandoContactoId = id;
      renderContactos();
    },
    onCancelarEdicion: () => {
      editandoContactoId = null;
      renderContactos();
    },
    onGuardarEdicion: async (id, cambios) => {
      const res = await fetch(`/api/contactos/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cambios),
      });
      if (!res.ok) {
        const data = await res.json();
        alert(data.error || 'No se pudo guardar el contacto');
        return;
      }
      editandoContactoId = null;
      cargarContactos();
    },
  });
}

function actualizarContadorSeleccion() {
  document.getElementById('seleccionadosCount').textContent = `${seleccionados.size} seleccionados`;
  actualizarEstimadoCreditos();
  // Los avisos de "Nueva campaña" dependen de qué contactos están elegidos.
  renderParametros();
  actualizarResumenFechasIndividual();
}

document.getElementById('btnSeleccionarTodos').addEventListener('click', () => {
  const todosSeleccionados = contactos.every((c) => seleccionados.has(c.id));
  if (todosSeleccionados) {
    contactos.forEach((c) => seleccionados.delete(c.id));
  } else {
    contactos.forEach((c) => seleccionados.add(c.id));
  }
  renderContactos();
});

// ==================== ENVÍO POR LOTES ====================
// Selecciona los próximos N contactos (reemplaza la selección actual)
// para mandar campañas cortas una atrás de otra, en vez de una sola
// campaña gigante — así una campaña larga no queda a mitad de camino
// si el servidor se reinicia, y es más fácil no pasarse del límite
// diario de conversaciones que da Meta.
let loteOffset = 0;

function actualizarLoteInfo() {
  const info = document.getElementById('loteInfo');
  if (loteOffset === 0 || contactos.length === 0) {
    info.textContent = '';
  } else {
    info.textContent = `Lote actual: contactos ${loteOffset - seleccionados.size + 1}–${Math.min(loteOffset, contactos.length)} de ${contactos.length}`;
  }
}

document.getElementById('btnSeleccionarLote').addEventListener('click', () => {
  if (contactos.length === 0) return;
  const tamano = Math.max(1, Number(document.getElementById('tamanoLote').value) || 100);
  if (loteOffset >= contactos.length) loteOffset = 0; // dio toda la vuelta a la lista, arranca de nuevo

  const lote = contactos.slice(loteOffset, loteOffset + tamano);
  seleccionados.clear();
  lote.forEach((c) => seleccionados.add(c.id));
  loteOffset += lote.length;

  renderContactos();
  actualizarLoteInfo();
});

document.getElementById('btnReiniciarLote').addEventListener('click', () => {
  loteOffset = 0;
  actualizarLoteInfo();
});

document.getElementById('btnEliminarTodos').addEventListener('click', async () => {
  if (contactos.length === 0) return;
  if (!confirm(`¿Eliminar los ${contactos.length} contactos? Esta acción no se puede deshacer.`)) return;
  await fetch('/api/contactos', { method: 'DELETE' });
  seleccionados.clear();
  cargarContactos();
});

document.getElementById('formAgregarContacto').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const telefono = form.telefono.value.trim();
  const nombre = form.nombre.value.trim();
  const fecha_recordatorio = form.fecha_recordatorio.value || null;
  const res = await fetch('/api/contactos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ telefono, nombre, fecha_recordatorio }),
  });
  if (res.ok) {
    form.reset();
    cargarContactos();
  } else {
    const data = await res.json();
    alert(data.error || 'No se pudo agregar el contacto');
  }
});

document.getElementById('inputArchivo').addEventListener('change', (e) => {
  document.getElementById('inputArchivoNombre').textContent = e.target.files[0]?.name || 'Ningún archivo seleccionado';
});

document.getElementById('formImportar').addEventListener('submit', async (e) => {
  e.preventDefault();
  const archivo = document.getElementById('inputArchivo').files[0];
  if (!archivo) return;

  const formData = new FormData();
  formData.append('archivo', archivo);

  const box = document.getElementById('importarResultado');
  const btn = e.target.querySelector('button[type="submit"]');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Importando…';
  btn.disabled = true;
  btn.classList.add('is-loading');

  try {
    const res = await fetch('/api/contactos/importar', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error al importar');

    box.classList.add('ok');
    box.textContent = textoResumenImportacion(data);
    document.getElementById('formImportar').reset();
    document.getElementById('inputArchivoNombre').textContent = 'Ningún archivo seleccionado';
    (data.contacto_ids || []).forEach((id) => seleccionados.add(id));
    cargarContactos();
    cargarListas();
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
});

// ==================== EMPRESAS (panel admin) ====================
//
// Cada empresa (ej: una odontología) es un espacio propio dentro del panel
// del admin: no tiene login ni conecta su propio WhatsApp — el admin elige
// acá con cuál de SUS números ya conectados manda, sube sus contactos y
// arma sus campañas. Reusa exactamente los mismos endpoints de contactos y
// campañas que las pestañas generales, pasando siempre `cliente_id =
// empresaDetalleId` en vez de operar sobre la cuenta logueada.

async function cargarEmpresas() {
  const res = await fetch('/api/admin/empresas');
  if (!res.ok) return;
  const data = await res.json();
  empresas = data.empresas || [];
  renderEmpresas();
}

function renderEmpresas() {
  document.getElementById('totalEmpresas').textContent = empresas.length;
  const tbody = document.getElementById('tablaEmpresas');
  tbody.innerHTML = '';
  if (empresas.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4"><div class="empty-state">Todavía no creaste ninguna empresa.</div></td></tr>`;
    return;
  }
  empresas.forEach((e) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(e.nombre_negocio || '(sin nombre)')}</td>
      <td>${e.phone_number_id ? escapeHtml(e.phone_number_id) : '<span class="muted">Sin asignar</span>'}</td>
      <td>${e.whatsapp_conectado ? '✓' : '—'}</td>
      <td><button class="btn btn-sm btn-outline" data-gestionar="${e.id}">Gestionar</button></td>
    `;
    tbody.appendChild(tr);
  });
  tbody.querySelectorAll('[data-gestionar]').forEach((btn) => {
    btn.addEventListener('click', () => abrirEmpresa(Number(btn.dataset.gestionar)));
  });
}

/**
 * Cuentas que se registraron solas (registro.html) — a diferencia de las
 * "empresas gestionadas" de arriba, tienen su propio login y su propio
 * panel; acá solo se les asigna uno de los números del admin para que dejen
 * de estar "pendiente_whatsapp" y puedan mandar campañas con sus plantillas.
 */
async function cargarClientesIndependientes() {
  await cargarNumerosParaSolicitudes();
  const res = await fetch('/api/admin/clientes-independientes');
  if (!res.ok) return;
  const data = await res.json();
  const tbody = document.getElementById('tablaClientesIndependientes');
  document.getElementById('totalClientesIndependientes').textContent = data.clientes.length;

  if (data.clientes.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7"><div class="empty-state">Todavía no hay cuentas registradas por su cuenta.</div></td></tr>`;
    return;
  }

  const opcionesNumero = (seleccionadoId) => `<option value="">— Sin asignar —</option>` +
    numerosAdminCache.map((n) => `<option value="${n.id}" ${seleccionadoId && n.phone_number_id === seleccionadoId ? 'selected' : ''}>${escapeHtml(n.etiqueta || n.phone_number_id)}</option>`).join('');

  const opcionesPlan = (planId) => `<option value="">— Sin plan (créditos) —</option>` +
    planesAdminCache.map((p) => `<option value="${p.id}" ${planId === p.id ? 'selected' : ''}>${escapeHtml(p.nombre)} (${p.mensajes_mes}/mes)</option>`).join('');

  tbody.innerHTML = data.clientes.map((c) => `
    <tr>
      <td>${escapeHtml(c.nombre_negocio || c.email)}</td>
      <td><select data-independiente-numero="${c.id}" class="estado-factura-select">${opcionesNumero(c.phone_number_id)}</select></td>
      <td><span class="estado-pill ${c.whatsapp_conectado ? 'estado-lista_para_enviar' : 'estado-pendiente'}">${c.whatsapp_conectado ? 'Conectada' : 'Pendiente'}</span></td>
      <td>
        <select data-independiente-plan="${c.id}" class="estado-factura-select">${opcionesPlan(c.plan_id)}</select>
        ${c.plan_contactos_disponibles ? `<div class="muted" style="font-size: 11.5px; margin-top: 4px;">Quedan ${c.plan_contactos_disponibles.MARKETING} de ${c.plan_mensajes_mes}/mes</div>` : ''}
      </td>
      <td>${c.creditos}</td>
      <td>
        <form class="inline-form" data-form-cargar-creditos="${c.id}" style="margin: 0;">
          <input type="number" step="1" placeholder="± créditos" required style="max-width: 100px" />
          <input type="text" placeholder="Motivo" required style="max-width: 150px" />
          <button type="submit" class="btn btn-sm btn-outline">Cargar</button>
        </form>
      </td>
      <td>
        <label class="ds-check" style="margin:0">
          <input type="checkbox" data-independiente-ds="${c.id}" ${c.direct_send_habilitado ? 'checked' : ''} />
          Activa
        </label>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-independiente-ds]').forEach((chk) => {
    chk.addEventListener('change', async (e) => {
      const res2 = await fetch(`/api/admin/clientes-independientes/${e.target.dataset.independienteDs}/direct-send`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ habilitado: e.target.checked }),
      });
      if (!res2.ok) {
        const errData = await res2.json().catch(() => ({}));
        alert(errData.error || 'No se pudo cambiar Send (beta)');
        e.target.checked = !e.target.checked;
      }
    });
  });

  tbody.querySelectorAll('[data-independiente-numero]').forEach((sel) => {
    sel.addEventListener('change', async (e) => {
      const res2 = await fetch(`/api/admin/clientes-independientes/${e.target.dataset.independienteNumero}/numero`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ whatsapp_numero_id: e.target.value || null }),
      });
      if (!res2.ok) {
        const errData = await res2.json().catch(() => ({}));
        alert(errData.error || 'No se pudo asignar el número');
      }
      cargarClientesIndependientes();
    });
  });

  tbody.querySelectorAll('[data-independiente-plan]').forEach((sel) => {
    sel.addEventListener('change', async (e) => {
      const res2 = await fetch(`/api/admin/clientes-independientes/${e.target.dataset.independientePlan}/plan`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan_id: e.target.value || null }),
      });
      if (!res2.ok) {
        const errData = await res2.json().catch(() => ({}));
        alert(errData.error || 'No se pudo asignar el plan');
      }
      cargarClientesIndependientes();
    });
  });

  tbody.querySelectorAll('[data-form-cargar-creditos]').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const [inputCantidad, inputMotivo] = form.querySelectorAll('input');
      const res2 = await fetch(`/api/admin/clientes-independientes/${form.dataset.formCargarCreditos}/creditos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cantidad: Number(inputCantidad.value), motivo: inputMotivo.value.trim() }),
      });
      const data2 = await res2.json();
      if (!res2.ok) {
        alert(data2.error || 'No se pudo cargar el crédito');
        return;
      }
      cargarClientesIndependientes();
    });
  });
}

async function cargarConfigCreditos() {
  const res = await fetch('/api/admin/configuracion-creditos');
  if (!res.ok) return;
  const { costos } = await res.json();
  document.getElementById('inputCostoMarketingTexto').value = costos.MARKETING.TEXTO;
  document.getElementById('inputCostoMarketingImagen').value = costos.MARKETING.IMAGEN;
  document.getElementById('inputCostoMarketingVideo').value = costos.MARKETING.VIDEO;
  document.getElementById('inputCostoUtilityTexto').value = costos.UTILITY.TEXTO;
  document.getElementById('inputCostoUtilityImagen').value = costos.UTILITY.IMAGEN;
  document.getElementById('inputCostoUtilityVideo').value = costos.UTILITY.VIDEO;
  document.getElementById('inputCostoAuthentication').value = costos.AUTHENTICATION;
}

document.getElementById('formConfigCreditos').addEventListener('submit', async (e) => {
  e.preventDefault();
  const box = document.getElementById('configCreditosResultado');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Guardando…';
  try {
    const res = await fetch('/api/admin/configuracion-creditos', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        MARKETING: {
          TEXTO: Number(document.getElementById('inputCostoMarketingTexto').value),
          IMAGEN: Number(document.getElementById('inputCostoMarketingImagen').value),
          VIDEO: Number(document.getElementById('inputCostoMarketingVideo').value),
        },
        UTILITY: {
          TEXTO: Number(document.getElementById('inputCostoUtilityTexto').value),
          IMAGEN: Number(document.getElementById('inputCostoUtilityImagen').value),
          VIDEO: Number(document.getElementById('inputCostoUtilityVideo').value),
        },
        AUTHENTICATION: Number(document.getElementById('inputCostoAuthentication').value),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo guardar');
    box.classList.add('ok');
    box.textContent = 'Costos actualizados.';
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  }
});

/** Trae el catálogo de planes y lo renderiza en filas editables. Se espera
 * (`await`) antes de listar las empresas independientes, que necesitan el
 * catálogo cargado para armar su selector de plan. */
async function cargarPlanesAdminCache() {
  const res = await fetch('/api/admin/planes');
  if (!res.ok) return;
  const { planes } = await res.json();
  planesAdminCache = planes;

  const tbody = document.getElementById('tablaPlanesMensuales');
  tbody.innerHTML = planesAdminCache.map((p) => `
    <tr data-plan-id="${p.id}">
      <td><input type="text" value="${escapeHtml(p.nombre)}" data-campo="nombre" style="max-width: 140px" required /></td>
      <td><input type="number" min="1" step="1" value="${p.mensajes_mes}" data-campo="mensajes_mes" style="max-width: 110px" required /></td>
      <td><input type="number" min="0" step="1" value="${p.precio_sin_iva}" data-campo="precio_sin_iva" style="max-width: 130px" required /></td>
    </tr>
  `).join('');
}

document.getElementById('btnGuardarPlanes').addEventListener('click', async () => {
  const box = document.getElementById('configPlanesResultado');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Guardando…';
  try {
    const filas = Array.from(document.querySelectorAll('#tablaPlanesMensuales tr'));
    const planes = filas.map((fila) => ({
      id: Number(fila.dataset.planId) || null,
      nombre: fila.querySelector('[data-campo="nombre"]').value.trim(),
      mensajes_mes: Number(fila.querySelector('[data-campo="mensajes_mes"]').value),
      precio_sin_iva: Number(fila.querySelector('[data-campo="precio_sin_iva"]').value),
    }));
    const res = await fetch('/api/admin/planes', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ planes }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo guardar');
    box.classList.add('ok');
    box.textContent = 'Planes actualizados.';
    await cargarPlanesAdminCache();
    cargarClientesIndependientes();
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  }
});

document.getElementById('formCrearEmpresa').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const nombre_negocio = document.getElementById('inputEmpresaNombre').value.trim();
  const box = document.getElementById('crearEmpresaResultado');
  const btn = form.querySelector('button[type="submit"]');

  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Creando…';
  btn.disabled = true;

  try {
    const res = await fetch('/api/admin/empresas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nombre_negocio }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo crear la empresa');

    box.classList.add('ok');
    box.textContent = `Empresa "${data.empresa.nombre_negocio}" creada.`;
    form.reset();
    await cargarEmpresas();
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---- Detalle de una empresa: número asignado + sus contactos + sus campañas ----

let empresaDetalleId = null;
let empresaContactos = [];
const empresaSeleccionados = new Set();
let empresaParametros = [];
let empresaLoteOffset = 0;

async function abrirEmpresa(id) {
  empresaDetalleId = id;
  const empresa = empresas.find((e) => e.id === id);
  document.getElementById('empresaDetalleNombre').textContent = empresa?.nombre_negocio || '';
  document.getElementById('empresasListado').classList.add('hidden');
  document.getElementById('empresaDetalle').classList.remove('hidden');

  empresaSeleccionados.clear();
  empresaLoteOffset = 0;
  empresaEditandoContactoId = null;
  empresaParametros = [];
  renderParametrosEmpresa();
  document.getElementById('empresaCampanaProgreso').classList.add('hidden');
  document.getElementById('cotizacionResultadoEmpresa').classList.add('hidden');
  document.getElementById('btnDescargarCotizacionPdfEmpresa').classList.add('hidden');

  await Promise.all([cargarNumerosParaEmpresa(), cargarContactosEmpresa(), cargarListasEmpresa()]);
}

document.getElementById('btnVolverEmpresas').addEventListener('click', () => {
  empresaDetalleId = null;
  document.getElementById('empresaDetalle').classList.add('hidden');
  document.getElementById('empresasListado').classList.remove('hidden');
});

/** Números ya conectados por el admin (misma fuente que la pestaña Webhook). */
async function cargarNumerosParaEmpresa() {
  const res = await fetch('/api/whatsapp/numeros');
  const data = await res.json();
  const select = document.getElementById('selectNumeroEmpresa');
  const empresa = empresas.find((e) => e.id === empresaDetalleId);
  select.innerHTML = `<option value="">— Sin asignar —</option>` +
    data.numeros.map((n) => `<option value="${n.id}">${escapeHtml(n.etiqueta || n.phone_number_id)}</option>`).join('');
  const actual = data.numeros.find((n) => n.phone_number_id === empresa?.phone_number_id);
  select.value = actual ? String(actual.id) : '';
}

document.getElementById('formNumeroEmpresa').addEventListener('submit', async (e) => {
  e.preventDefault();
  const whatsapp_numero_id = document.getElementById('selectNumeroEmpresa').value;
  const box = document.getElementById('numeroEmpresaResultado');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Guardando…';

  try {
    const res = await fetch(`/api/admin/empresas/${empresaDetalleId}/numero`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ whatsapp_numero_id }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo asignar el número');
    empresas = empresas.map((e) => (e.id === data.empresa.id ? { ...e, ...data.empresa } : e));
    box.classList.add('ok');
    box.textContent = 'Número asignado.';
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  }
});

/** Query string con la empresa que se está gestionando — la usan todos los fetch de este bloque. */
function paramsEmpresaDetalle() {
  return `?cliente_id=${encodeURIComponent(empresaDetalleId)}`;
}

async function cargarContactosEmpresa() {
  const res = await fetch(`/api/contactos${paramsEmpresaDetalle()}`);
  const data = await res.json();
  empresaContactos = Array.isArray(data.contactos) ? data.contactos : [];
  renderContactosEmpresa();
}

let empresaListasGuardadas = [];

async function cargarListasEmpresa() {
  const res = await fetch(`/api/listas${paramsEmpresaDetalle()}`);
  const data = await res.json();
  empresaListasGuardadas = data.listas || [];
  renderListasGuardadas({
    tbody: document.getElementById('tablaListasEmpresa'),
    totalEl: document.getElementById('totalListasEmpresa'),
    listas: empresaListasGuardadas,
    onUsar: async (lista) => {
      await cargarContactosEmpresa();
      const cargados = new Set(empresaContactos.map((c) => c.id));
      empresaSeleccionados.clear();
      lista.contacto_ids.forEach((id) => { if (cargados.has(id)) empresaSeleccionados.add(id); });
      renderContactosEmpresa();
      const card = document.getElementById('tablaContactosEmpresa').closest('.card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      avisarSeleccionParcial(empresaSeleccionados.size, lista.contacto_ids.length);
    },
    onEliminar: async (id) => {
      await fetch(`/api/listas/${id}${paramsEmpresaDetalle()}`, { method: 'DELETE' });
      cargarListasEmpresa();
    },
  });
}

document.getElementById('btnCotizacionEmpresa').addEventListener('click', () => {
  calcularYMostrarCotizacion({
    contactoIds: Array.from(empresaSeleccionados),
    clienteId: empresaDetalleId,
    box: document.getElementById('cotizacionResultadoEmpresa'),
    btnDescargar: document.getElementById('btnDescargarCotizacionPdfEmpresa'),
  });
});

/**
 * Abre Historial con esta empresa elegida en el selector admin y dispara
 * el mismo formulario de tarifa que ya existe ahí — para no duplicar esa
 * UI, se reusa el flujo entero (cargarClientesFacturables/facturacionConfig).
 */
document.getElementById('btnConfigurarTarifaEmpresa').addEventListener('click', async () => {
  document.querySelector('.tab-btn[data-tab="historial"]').click();
  await cargarClientesFacturables();
  const empresaComoCliente = clientesFacturables.find((c) => c.cliente_id === empresaDetalleId);
  if (empresaComoCliente) {
    facturacionConfig = empresaComoCliente;
    document.getElementById('clienteFacturar').value = String(empresaDetalleId);
  }
  renderResumenTarifa();
  await cargarCampanas();
  cargarFacturas();
  document.getElementById('btnConfigTarifa').click();
});

let empresaEditandoContactoId = null;

function renderContactosEmpresa() {
  renderTablaContactos({
    tbody: document.getElementById('tablaContactosEmpresa'),
    lista: empresaContactos,
    seleccionados: empresaSeleccionados,
    editandoId: empresaEditandoContactoId,
    totalEl: document.getElementById('totalContactosEmpresa'),
    onCambioSeleccion: actualizarContadorSeleccionEmpresa,
    onEliminar: async (id) => {
      await fetch(`/api/contactos/${id}${paramsEmpresaDetalle()}`, { method: 'DELETE' });
      empresaSeleccionados.delete(id);
      cargarContactosEmpresa();
    },
    onEditar: (id) => {
      empresaEditandoContactoId = id;
      renderContactosEmpresa();
    },
    onCancelarEdicion: () => {
      empresaEditandoContactoId = null;
      renderContactosEmpresa();
    },
    onGuardarEdicion: async (id, cambios) => {
      const res = await fetch(`/api/contactos/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...cambios, cliente_id: empresaDetalleId }),
      });
      if (!res.ok) {
        const data = await res.json();
        alert(data.error || 'No se pudo guardar el contacto');
        return;
      }
      empresaEditandoContactoId = null;
      cargarContactosEmpresa();
    },
  });
}

function actualizarContadorSeleccionEmpresa() {
  document.getElementById('seleccionadosCountEmpresa').textContent = `${empresaSeleccionados.size} seleccionados`;
  document.getElementById('empresaCampanaContactosCount').textContent = empresaSeleccionados.size;
  renderParametrosEmpresa();
  actualizarResumenFechasIndividualEmpresa();
}

document.getElementById('btnSeleccionarTodosEmpresa').addEventListener('click', () => {
  const todosSeleccionados = empresaContactos.every((c) => empresaSeleccionados.has(c.id));
  if (todosSeleccionados) {
    empresaContactos.forEach((c) => empresaSeleccionados.delete(c.id));
  } else {
    empresaContactos.forEach((c) => empresaSeleccionados.add(c.id));
  }
  renderContactosEmpresa();
});

document.getElementById('btnSeleccionarLoteEmpresa').addEventListener('click', () => {
  if (empresaContactos.length === 0) return;
  const tamano = Math.max(1, Number(document.getElementById('tamanoLoteEmpresa').value) || 100);
  if (empresaLoteOffset >= empresaContactos.length) empresaLoteOffset = 0;

  const lote = empresaContactos.slice(empresaLoteOffset, empresaLoteOffset + tamano);
  empresaSeleccionados.clear();
  lote.forEach((c) => empresaSeleccionados.add(c.id));
  empresaLoteOffset += lote.length;
  renderContactosEmpresa();
});

document.getElementById('btnReiniciarLoteEmpresa').addEventListener('click', () => {
  empresaLoteOffset = 0;
});

document.getElementById('btnEliminarTodosEmpresa').addEventListener('click', async () => {
  if (empresaContactos.length === 0) return;
  if (!confirm(`¿Eliminar los ${empresaContactos.length} contactos de esta empresa? Esta acción no se puede deshacer.`)) return;
  await fetch(`/api/contactos${paramsEmpresaDetalle()}`, { method: 'DELETE' });
  empresaSeleccionados.clear();
  cargarContactosEmpresa();
});

document.getElementById('formAgregarContactoEmpresa').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const telefono = form.telefono.value.trim();
  const nombre = form.nombre.value.trim();
  const fecha_recordatorio = form.fecha_recordatorio.value || null;
  const res = await fetch('/api/contactos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ telefono, nombre, fecha_recordatorio, cliente_id: empresaDetalleId }),
  });
  if (res.ok) {
    form.reset();
    cargarContactosEmpresa();
  } else {
    const data = await res.json();
    alert(data.error || 'No se pudo agregar el contacto');
  }
});

document.getElementById('formImportarEmpresa').addEventListener('submit', async (e) => {
  e.preventDefault();
  const archivo = document.getElementById('inputArchivoEmpresa').files[0];
  if (!archivo) return;

  const formData = new FormData();
  formData.append('archivo', archivo);
  formData.append('cliente_id', empresaDetalleId);

  const box = document.getElementById('importarResultadoEmpresa');
  const btn = e.target.querySelector('button[type="submit"]');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Importando…';
  btn.disabled = true;
  btn.classList.add('is-loading');

  try {
    const res = await fetch('/api/contactos/importar', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error al importar');

    box.classList.add('ok');
    box.textContent = textoResumenImportacion(data);
    document.getElementById('formImportarEmpresa').reset();
    (data.contacto_ids || []).forEach((id) => empresaSeleccionados.add(id));
    cargarContactosEmpresa();
    cargarListasEmpresa();
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
});

function renderParametrosEmpresa() {
  renderParametrosEn(document.getElementById('parametrosListaEmpresa'), empresaParametros, () => renderParametrosEmpresa(), {
    contactosElegidos: () => empresaContactos.filter((c) => empresaSeleccionados.has(c.id)),
    datalistId: 'columnasContactosEmpresaLista',
  });
  document.getElementById('columnasContactosEmpresaLista').innerHTML = columnasDeContactos(empresaContactos.filter((c) => empresaSeleccionados.has(c.id)))
    .map((k) => `<option value="${escapeHtml(k)}"></option>`).join('');
}

document.getElementById('btnAgregarParametroEmpresa').addEventListener('click', () => {
  empresaParametros.push({ tipo: 'nombre', valor: '', clave: '' });
  renderParametrosEmpresa();
});

document.getElementById('checkFechaIndividualEmpresa').addEventListener('change', (e) => {
  document.getElementById('campoFechaComunEmpresa').classList.toggle('hidden', e.target.checked);
  actualizarResumenFechasIndividualEmpresa();
});

document.getElementById('checkFlowBotonEmpresa').addEventListener('change', (e) => {
  document.getElementById('campoFlowActionDataEmpresa').classList.toggle('hidden', !e.target.checked);
});

document.getElementById('btnEnviarCampanaEmpresa').addEventListener('click', async () => {
  const template_nombre = document.getElementById('templateNombreEmpresa').value.trim();
  const idioma = document.getElementById('templateIdiomaEmpresa').value.trim() || 'es';
  const contacto_ids = Array.from(empresaSeleccionados);
  const box = document.getElementById('empresaCampanaProgreso');
  const individual = document.getElementById('checkFechaIndividualEmpresa').checked;
  const fechaProgramada = document.getElementById('inputFechaProgramadaEmpresa').value;

  if (!template_nombre) {
    mostrarErrorEnvio(box, 'Escribe el nombre exacto de la plantilla.', document.getElementById('templateNombreEmpresa'));
    return;
  }
  if (contacto_ids.length === 0) {
    mostrarErrorEnvio(box, 'No hay contactos seleccionados para esta empresa. Márcalos en la lista de arriba.');
    return;
  }
  const flowBoton = document.getElementById('checkFlowBotonEmpresa').checked;
  const flowActionData = leerFlowActionData(document.getElementById('inputFlowActionDataEmpresa'));
  if (flowBoton && !flowActionData.ok) {
    mostrarErrorEnvio(box, 'El JSON de "Datos para la primera pantalla del formulario" no es válido. Déjalo vacío si no lo necesitas.', document.getElementById('inputFlowActionDataEmpresa'));
    return;
  }
  const errorParam = validarParametrosCliente(empresaParametros);
  if (errorParam) {
    mostrarErrorEnvio(box, errorParam.mensaje, document.querySelectorAll(`#parametrosListaEmpresa ${errorParam.selector}`)[errorParam.idx]);
    return;
  }
  const analisis = analizarEnvio(empresaContactos.filter((c) => empresaSeleccionados.has(c.id)), empresaParametros, individual);
  if (analisis.enviables.length === 0) {
    const motivos = [];
    if (analisis.sinDato.length > 0) motivos.push(`${analisis.sinDato.length} no tienen el dato de algún parámetro`);
    if (analisis.sinFecha.length > 0) motivos.push(`${analisis.sinFecha.length} no tienen fecha de envío propia`);
    mostrarErrorEnvio(box, `Ningún contacto seleccionado se puede enviar: ${motivos.join(' y ')}.`);
    return;
  }
  box.classList.add('hidden');
  const confirmado = await confirmarEnModal({
    cuerpoHtml: htmlResumenEnvio({
      template_nombre,
      idioma,
      cuerpo: '',
      lista: empresaParametros,
      individual,
      fechaProgramada,
      recurrente: document.getElementById('checkRecurrenteMensualEmpresa').checked,
      analisis,
    }),
    textoConfirmar: individual || fechaProgramada
      ? `Programar para ${analisis.enviables.length} ${analisis.enviables.length === 1 ? 'contacto' : 'contactos'}`
      : `Enviar a ${analisis.enviables.length} ${analisis.enviables.length === 1 ? 'contacto' : 'contactos'}`,
  });
  if (!confirmado) return;

  const btn = document.getElementById('btnEnviarCampanaEmpresa');
  btn.disabled = true;
  btn.classList.add('is-loading');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = individual ? 'Creando recordatorios…' : 'Iniciando envío…';

  try {
    const formData = new FormData();
    formData.append('cliente_id', empresaDetalleId);
    formData.append('template_nombre', template_nombre);
    formData.append('idioma', idioma);
    formData.append('contacto_ids', JSON.stringify(contacto_ids));
    formData.append('parametros', JSON.stringify(empresaParametros));
    if (individual) {
      formData.append('individual', 'true');
    } else if (fechaProgramada) {
      formData.append('fecha_programada', fechaProgramada);
    }
    if (document.getElementById('checkRecurrenteMensualEmpresa').checked) {
      formData.append('recurrente_mensual', 'true');
    }
    if (flowBoton) {
      formData.append('flow_boton', 'true');
      if (flowActionData.valor) formData.append('flow_action_data', flowActionData.valor);
    }
    const archivoImagen = document.getElementById('templateImagenEmpresa').files[0];
    if (archivoImagen) formData.append('imagen', archivoImagen);

    const res = await fetch('/api/campanas', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error al crear la campaña');

    btn.classList.remove('is-loading');

    if (individual) {
      const hayOmitidos = data.omitidos.length > 0 || (data.omitidos_parametros || []).length > 0;
      box.classList.add(hayOmitidos ? 'error' : 'ok');
      let texto = `Se crearon ${data.creadas} envíos individuales de ${data.total} contactos. Cada uno sale en su propia fecha.`;
      if (data.omitidos.length > 0) {
        texto += `\nOmitidos (sin fecha de envío propia): ${listaCorta(data.omitidos)}`;
      }
      texto += textoOmitidosParametros(data.omitidos_parametros);
      box.textContent = texto;
      btn.disabled = false;
    } else if (data.programada) {
      box.classList.add('ok');
      box.textContent = `Campaña programada para ${new Date(fechaProgramada).toLocaleString('es-CO')}. Se mandará sola llegado el momento.`;
      btn.disabled = false;
    } else {
      pollProgresoCampana(data.campana_id, data.total, box, btn, paramsEmpresaDetalle());
    }
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
});

// ==================== CAMPAÑA (parámetros dinámicos) ====================

// Mismo criterio que normalizeHeader() del servidor (csv.js): minúsculas y sin acentos.
function normalizarClaveColumna(texto) {
  return String(texto || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function variablesDeContacto(contacto) {
  try {
    return JSON.parse(contacto.variables_json || '{}') || {};
  } catch {
    return {};
  }
}

/** Valor literal que recibiría este contacto en el parámetro `p` ('' si no tiene el dato). Igual que resolverParametros() del servidor. */
function valorDeParametro(p, contacto) {
  if (p.tipo === 'nombre') return String(contacto.nombre || '').trim();
  if (p.tipo === 'variable') return String(variablesDeContacto(contacto)[normalizarClaveColumna(p.clave)] ?? '').trim();
  return String(p.valor || '').trim();
}

/** Columnas extra (variables) que traen los contactos dados, para sugerirlas al elegir "dato de una columna". */
function columnasDeContactos(lista) {
  const columnas = new Set();
  lista.forEach((c) => Object.keys(variablesDeContacto(c)).forEach((k) => columnas.add(k)));
  return Array.from(columnas).sort();
}

function recortar(texto, max = 60) {
  const t = String(texto);
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** Texto de ayuda bajo cada parámetro: qué se enviará y a cuántos contactos les falta el dato. */
function ayudaDeParametro(p, elegidos) {
  if (p.tipo === 'fijo') {
    const valor = String(p.valor || '').trim();
    if (!valor) return { texto: 'Escribe el texto que se enviará: ahora está vacío.', nivel: 'error' };
    return { texto: `Todos recibirán exactamente: «${recortar(valor)}»`, nivel: 'ok' };
  }
  if (p.tipo === 'variable' && !String(p.clave || '').trim()) {
    return { texto: 'Indica el nombre de la columna de tu archivo que trae este dato.', nivel: 'error' };
  }
  const queDato = p.tipo === 'nombre' ? 'nombre' : `dato de la columna «${String(p.clave).trim()}»`;
  if (elegidos.length === 0) {
    return { texto: `Cada contacto recibirá tal cual su ${queDato}. Selecciona contactos para comprobarlo.`, nivel: '' };
  }
  const faltan = elegidos.filter((c) => !valorDeParametro(p, c)).length;
  if (faltan === 0) return { texto: `Los ${elegidos.length} contactos seleccionados tienen este ${p.tipo === 'nombre' ? 'nombre' : 'dato'}.`, nivel: 'ok' };
  if (faltan === elegidos.length && p.tipo === 'variable') {
    const columnas = columnasDeContactos(elegidos);
    return {
      texto: `Ningún contacto seleccionado tiene la columna «${String(p.clave).trim()}».${columnas.length ? ` Columnas disponibles: ${columnas.join(', ')}.` : ' Tus contactos no traen columnas extra.'}`,
      nivel: 'error',
    };
  }
  return { texto: `${faltan} de ${elegidos.length} contactos no tienen este ${p.tipo === 'nombre' ? 'nombre' : 'dato'} y se omitirán (no se envía vacío ni con su teléfono).`, nivel: 'warn' };
}

/** Primer error de la lista de parámetros (para frenar el envío con un mensaje claro), o null. */
function validarParametrosCliente(lista) {
  for (let i = 0; i < lista.length; i += 1) {
    const p = lista[i];
    if (p.tipo === 'fijo' && !String(p.valor || '').trim()) return { idx: i, mensaje: `Escribe el texto fijo del parámetro {{${i + 1}}} o cambia su tipo.`, selector: '.param-valor' };
    if (p.tipo === 'variable' && !String(p.clave || '').trim()) return { idx: i, mensaje: `Indica la columna del archivo para el parámetro {{${i + 1}}}.`, selector: '.param-clave' };
  }
  return null;
}

/** Texto de la plantilla con los {{N}} resaltados; con `valores` los reemplaza (y marca los que faltan). */
function htmlCuerpoPlantilla(cuerpo, valores = null) {
  return escapeHtml(cuerpo).replace(/\{\{(\d+)\}\}/g, (hueco, n) => {
    if (!valores) return `<mark class="param-hueco">${hueco}</mark>`;
    const valor = valores[Number(n) - 1];
    if (valor === undefined) return `<mark class="param-hueco param-hueco-falta">${hueco}</mark>`;
    if (valor === '') return '<mark class="param-hueco param-hueco-falta">[falta el dato]</mark>';
    return `<mark class="param-valor-previo">${escapeHtml(valor)}</mark>`;
  });
}

/** Cantidad de parámetros que pide el texto de una plantilla (el {{N}} más alto). */
function cantidadParametrosDeCuerpo(cuerpo) {
  let max = 0;
  String(cuerpo || '').replace(/\{\{(\d+)\}\}/g, (_, n) => { max = Math.max(max, Number(n)); return ''; });
  return max;
}

// Cuerpo de la plantilla elegida en "Nueva campaña" (vacío si se escribió el nombre a mano o no tiene texto cargado).
let plantillaCuerpoActual = '';

/** Refresca el texto de la plantilla, el aviso de cantidad, las columnas sugeridas y la vista previa del mensaje. */
function actualizarPanelParametros() {
  const elegidos = contactos.filter((c) => seleccionados.has(c.id));
  const bloqueCuerpo = document.getElementById('plantillaCuerpoBloque');
  const aviso = document.getElementById('parametrosAviso');
  const vista = document.getElementById('parametrosVistaPrevia');

  document.getElementById('columnasContactosLista').innerHTML = columnasDeContactos(elegidos)
    .map((k) => `<option value="${escapeHtml(k)}"></option>`).join('');

  if (!plantillaCuerpoActual) {
    bloqueCuerpo.classList.add('hidden');
    aviso.classList.add('hidden');
    vista.classList.add('hidden');
    return;
  }

  bloqueCuerpo.classList.remove('hidden');
  document.getElementById('plantillaCuerpoTexto').innerHTML = htmlCuerpoPlantilla(plantillaCuerpoActual);

  const pedidos = cantidadParametrosDeCuerpo(plantillaCuerpoActual);
  if (pedidos !== parametros.length) {
    aviso.className = 'param-aviso param-aviso-warn';
    aviso.textContent = pedidos === 0
      ? `Esta plantilla no usa parámetros, pero tienes ${parametros.length} configurados. Quítalos para no enviar datos de más.`
      : `Esta plantilla tiene ${pedidos} ${pedidos === 1 ? 'parámetro' : 'parámetros'} y tienes ${parametros.length} configurados. Deben coincidir.`;
  } else {
    aviso.className = 'param-aviso hidden';
    aviso.textContent = '';
  }

  // Vista previa con el primer contacto seleccionado que tenga todos los datos (si no hay, con el primero).
  const ejemplo = elegidos.find((c) => parametros.every((p) => valorDeParametro(p, c))) || elegidos[0];
  vista.classList.remove('hidden');
  const quien = document.getElementById('parametrosVistaPreviaQuien');
  if (ejemplo) {
    quien.textContent = `· con los datos de ${ejemplo.nombre || ejemplo.telefono}`;
    document.getElementById('parametrosVistaPreviaTexto').innerHTML = htmlCuerpoPlantilla(plantillaCuerpoActual, parametros.map((p) => valorDeParametro(p, ejemplo)));
  } else {
    quien.textContent = '· selecciona contactos para ver un ejemplo real';
    document.getElementById('parametrosVistaPreviaTexto').innerHTML = htmlCuerpoPlantilla(plantillaCuerpoActual, parametros.map((p) => (p.tipo === 'fijo' ? String(p.valor || '').trim() : undefined)));
  }
}

// ---- Estado de la fecha de envío individual de un contacto ----

/** 'sin' (no tiene), 'vencida' (ya pasó: se enviaría ahora mismo) o 'futura' (queda programada). */
function estadoFechaContacto(contacto) {
  const fecha = parsearFechaUtc(contacto.fecha_recordatorio);
  if (!fecha) return 'sin';
  return fecha.getTime() <= Date.now() ? 'vencida' : 'futura';
}

function conteoFechas(lista) {
  const conteo = { futura: 0, vencida: 0, sin: 0 };
  lista.forEach((c) => { conteo[estadoFechaContacto(c)] += 1; });
  return conteo;
}

/** Pinta bajo el checkbox "Fecha individual" cuántos de los contactos elegidos quedan programados, se envían ya o se omiten. */
function pintarResumenFechasIndividual(box, activo, elegidos) {
  if (!activo) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  if (elegidos.length === 0) {
    box.textContent = 'Selecciona contactos para ver cuántos tienen fecha propia. Con esta opción se ignora la fecha común.';
    return;
  }
  const { futura, vencida, sin } = conteoFechas(elegidos);
  const partes = [`De ${elegidos.length} contactos seleccionados: ${futura} con fecha futura (se programan)`];
  if (vencida > 0) partes.push(`${vencida} con fecha vencida (se enviarán ahora mismo)`);
  if (sin > 0) partes.push(`${sin} sin fecha (se omitirán)`);
  box.textContent = `${partes.join(' · ')}. Con esta opción se ignora la fecha común.`;
}

function actualizarResumenFechasIndividual() {
  pintarResumenFechasIndividual(
    document.getElementById('resumenFechasIndividual'),
    document.getElementById('checkFechaIndividual').checked,
    contactos.filter((c) => seleccionados.has(c.id))
  );
}

function actualizarResumenFechasIndividualEmpresa() {
  pintarResumenFechasIndividual(
    document.getElementById('resumenFechasIndividualEmpresa'),
    document.getElementById('checkFechaIndividualEmpresa').checked,
    empresaContactos.filter((c) => empresaSeleccionados.has(c.id))
  );
}

// ---- Revisión previa al envío ----

/**
 * Separa los contactos elegidos en: se enviarán, les falta el dato de un
 * parámetro, o (modo individual) no tienen fecha propia. Igual criterio que
 * el servidor, para que lo que se muestra antes sea lo que pasa después.
 */
function analizarEnvio(elegidos, lista, individual) {
  const analisis = { enviables: [], sinDato: [], sinFecha: [], vencidas: 0, futuras: 0 };
  elegidos.forEach((c) => {
    const faltantes = lista.map((p, i) => (valorDeParametro(p, c) ? 0 : i + 1)).filter(Boolean);
    if (faltantes.length > 0) {
      analisis.sinDato.push({ contacto: c, faltantes });
      return;
    }
    if (individual) {
      const estado = estadoFechaContacto(c);
      if (estado === 'sin') {
        analisis.sinFecha.push(c);
        return;
      }
      if (estado === 'vencida') analisis.vencidas += 1;
      else analisis.futuras += 1;
    }
    analisis.enviables.push(c);
  });
  return analisis;
}

function etiquetaParametro(p, idx) {
  if (p.tipo === 'nombre') return `{{${idx + 1}}} → nombre del contacto`;
  if (p.tipo === 'variable') return `{{${idx + 1}}} → columna «${escapeHtml(String(p.clave).trim())}»`;
  return `{{${idx + 1}}} → texto fijo «${escapeHtml(recortar(String(p.valor).trim()))}»`;
}

/** HTML del modal "Revisa antes de enviar". */
function htmlResumenEnvio({ template_nombre, idioma, cuerpo, lista, individual, fechaProgramada, recurrente, analisis }) {
  const filas = [];
  filas.push(`<div class="resumen-fila"><dt>Plantilla</dt><dd>${escapeHtml(template_nombre)} <span class="muted">· idioma ${escapeHtml(idioma)}</span></dd></div>`);

  if (lista.length > 0) {
    filas.push(`<div class="resumen-fila"><dt>Parámetros</dt><dd><ul class="resumen-lista">${lista.map((p, i) => `<li>${etiquetaParametro(p, i)}</li>`).join('')}</ul></dd></div>`);
  }
  if (cuerpo && analisis.enviables.length > 0) {
    const ejemplo = analisis.enviables[0];
    filas.push(`<div class="resumen-fila"><dt>Mensaje de ejemplo <span class="muted">(para ${escapeHtml(ejemplo.nombre || ejemplo.telefono)})</span></dt><dd><div class="param-preview-texto">${htmlCuerpoPlantilla(cuerpo, lista.map((p) => valorDeParametro(p, ejemplo)))}</div></dd></div>`);
  }

  let cuando;
  if (individual) {
    cuando = `Cada contacto en su propia fecha: ${analisis.futuras} programados`;
    if (analisis.vencidas > 0) cuando += `, <strong>${analisis.vencidas} con fecha vencida que se enviarán ahora mismo</strong>`;
  } else if (fechaProgramada) {
    cuando = `Programado para ${escapeHtml(new Date(fechaProgramada).toLocaleString('es-CO'))}`;
  } else {
    cuando = '<strong>Ahora mismo</strong>';
  }
  if (recurrente) cuando += ' · se repite cada mes';
  filas.push(`<div class="resumen-fila"><dt>Cuándo</dt><dd>${cuando}</dd></div>`);

  let destinatarios = `<strong>${analisis.enviables.length}</strong> ${analisis.enviables.length === 1 ? 'contacto' : 'contactos'} recibirán el mensaje`;
  filas.push(`<div class="resumen-fila"><dt>Se enviará a</dt><dd>${destinatarios}</dd></div>`);

  if (analisis.sinDato.length > 0) {
    const nombres = analisis.sinDato.map((o) => `${escapeHtml(o.contacto.telefono)} (falta {{${o.faltantes.join('}}, {{')}}})`);
    filas.push(`<div class="resumen-fila resumen-aviso"><dt>Se omitirán por falta de dato</dt><dd>${analisis.sinDato.length}: ${nombres.slice(0, 5).join(', ')}${nombres.length > 5 ? ` y ${nombres.length - 5} más` : ''}</dd></div>`);
  }
  if (analisis.sinFecha.length > 0) {
    const tels = analisis.sinFecha.map((c) => escapeHtml(c.telefono));
    filas.push(`<div class="resumen-fila resumen-aviso"><dt>Se omitirán por no tener fecha de envío</dt><dd>${analisis.sinFecha.length}: ${tels.slice(0, 5).join(', ')}${tels.length > 5 ? ` y ${tels.length - 5} más` : ''}</dd></div>`);
  }
  return `<dl>${filas.join('')}</dl>`;
}

/** Abre el modal de revisión y resuelve `true` si el usuario confirma, `false` si vuelve a corregir (botón, Esc o clic fuera). */
function confirmarEnModal({ cuerpoHtml, textoConfirmar, titulo = 'Revisa antes de enviar', textoVolver = 'Volver y corregir' }) {
  const modal = document.getElementById('modalResumenEnvio');
  const btnConfirmar = document.getElementById('modalResumenEnvioConfirmar');
  const btnVolver = document.getElementById('modalResumenEnvioVolver');
  const previoFoco = document.activeElement;
  document.getElementById('modalResumenEnvioCuerpo').innerHTML = cuerpoHtml;
  document.getElementById('modalResumenEnvioTitulo').textContent = titulo;
  btnVolver.textContent = textoVolver;
  btnConfirmar.textContent = textoConfirmar;
  modal.classList.remove('hidden');
  btnConfirmar.focus();

  return new Promise((resolve) => {
    const cerrar = (resultado) => {
      modal.classList.add('hidden');
      document.removeEventListener('keydown', alTeclear);
      modal.removeEventListener('click', alClicFuera);
      btnConfirmar.onclick = null;
      btnVolver.onclick = null;
      if (previoFoco && previoFoco.focus) previoFoco.focus();
      resolve(resultado);
    };
    const alTeclear = (e) => { if (e.key === 'Escape') cerrar(false); };
    const alClicFuera = (e) => { if (e.target === modal) cerrar(false); };
    document.addEventListener('keydown', alTeclear);
    modal.addEventListener('click', alClicFuera);
    btnConfirmar.onclick = () => cerrar(true);
    btnVolver.onclick = () => cerrar(false);
  });
}

/** Muestra un error de validación en la caja de resultado (en vez de un alert) y lleva el foco al campo con el problema. */
function mostrarErrorEnvio(box, mensaje, campo = null) {
  box.classList.remove('hidden', 'ok');
  box.classList.add('error');
  box.textContent = mensaje;
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  if (campo) campo.focus();
}

/** Texto de los contactos que el servidor dejó afuera por falta de dato en un parámetro. */
function textoOmitidosParametros(omitidosParametros) {
  if (!omitidosParametros || omitidosParametros.length === 0) return '';
  const detalle = omitidosParametros.map((o) => `${o.telefono} (falta ${o.faltantes.join(', ')})`);
  return `\nOmitidos por falta de dato en un parámetro: ${listaCorta(detalle)}`;
}

/**
 * Dibuja el builder de parámetros ({{1}}, {{2}}, …) dentro de `cont`, a
 * partir del array `lista` — la usan tanto la pestaña general Nueva
 * campaña como la campaña de una empresa, cada una con su propio
 * contenedor y su propio array, para no duplicar este bloque de UI.
 */
function renderParametrosEn(cont, lista, onChange, { contactosElegidos = () => [], datalistId = 'columnasContactosLista', onEdit = () => {} } = {}) {
  cont.innerHTML = '';
  lista.forEach((p, idx) => {
    const fila = document.createElement('div');
    fila.className = 'param-fila';
    const esFijo = p.tipo === 'fijo';
    const esVariable = p.tipo === 'variable';
    fila.innerHTML = `
      <div class="param-row">
        <span class="param-index" aria-hidden="true">{{${idx + 1}}}</span>
        <select data-idx="${idx}" class="param-tipo" aria-label="¿Qué va en {{${idx + 1}}}?">
          <option value="nombre" ${p.tipo === 'nombre' ? 'selected' : ''}>Nombre del contacto</option>
          <option value="variable" ${esVariable ? 'selected' : ''}>Dato de una columna del archivo</option>
          <option value="fijo" ${esFijo ? 'selected' : ''}>Texto fijo (igual para todos)</option>
        </select>
        <input type="text" data-idx="${idx}" class="param-valor${esFijo ? '' : ' hidden'}" placeholder="Escribe el texto exacto que se enviará"
          aria-label="Texto fijo de {{${idx + 1}}}" value="${escapeHtml(p.valor || '')}" />
        <input type="text" data-idx="${idx}" class="param-clave${esVariable ? '' : ' hidden'}" placeholder="Nombre de la columna (ej: fecha_cita)"
          aria-label="Columna del archivo para {{${idx + 1}}}" list="${datalistId}" autocomplete="off" value="${escapeHtml(p.clave || '')}" />
        <button type="button" class="btn-danger-sm" data-remove="${idx}" title="Quitar" aria-label="Quitar parámetro ${idx + 1}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
      </div>
      <div class="param-ayuda" data-ayuda="${idx}" role="status" aria-live="polite"></div>
    `;
    cont.appendChild(fila);
  });

  // Mensaje bajo cada fila: qué se enviará y a cuántos contactos les falta el dato.
  const pintarAyudas = () => {
    const elegidos = contactosElegidos();
    cont.querySelectorAll('[data-ayuda]').forEach((el) => {
      const idx = Number(el.dataset.ayuda);
      const p = lista[idx];
      const { texto, nivel } = ayudaDeParametro(p, elegidos);
      el.textContent = texto;
      el.className = `param-ayuda${nivel ? ` param-ayuda-${nivel}` : ''}`;
    });
    onEdit();
  };

  cont.querySelectorAll('.param-tipo').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.idx);
      lista[idx].tipo = e.target.value;
      onChange();
    });
  });
  cont.querySelectorAll('.param-valor').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      const idx = Number(e.target.dataset.idx);
      lista[idx].valor = e.target.value;
      pintarAyudas();
    });
    inp.addEventListener('blur', pintarAyudas);
  });
  cont.querySelectorAll('.param-clave').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      const idx = Number(e.target.dataset.idx);
      lista[idx].clave = e.target.value;
      pintarAyudas();
    });
    inp.addEventListener('blur', pintarAyudas);
  });
  pintarAyudas();
  cont.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      lista.splice(Number(btn.dataset.remove), 1);
      onChange();
    });
  });
}

function renderParametros() {
  renderParametrosEn(document.getElementById('parametrosLista'), parametros, renderParametros, {
    contactosElegidos: () => contactos.filter((c) => seleccionados.has(c.id)),
    onEdit: actualizarPanelParametros,
  });
}

document.getElementById('btnAgregarParametro').addEventListener('click', () => {
  parametros.push({ tipo: 'nombre', valor: '', clave: '' });
  renderParametros();
});

document.getElementById('checkFechaIndividual').addEventListener('change', (e) => {
  document.getElementById('campoFechaComun').classList.toggle('hidden', e.target.checked);
  actualizarResumenFechasIndividual();
});

document.getElementById('checkFlowBoton').addEventListener('change', (e) => {
  document.getElementById('campoFlowActionData').classList.toggle('hidden', !e.target.checked);
});

/**
 * Valida el JSON opcional de `flow_action_data` antes de mandar la
 * campaña. Devuelve `{ ok, valor }`: `valor` es el string a mandar (o
 * '' si está vacío), y `ok=false` si el usuario escribió algo que no
 * parsea como JSON.
 */
function leerFlowActionData(input) {
  const texto = input.value.trim();
  if (!texto) return { ok: true, valor: '' };
  try {
    JSON.parse(texto);
    return { ok: true, valor: texto };
  } catch {
    return { ok: false, valor: texto };
  }
}

document.getElementById('btnEnviarCampana').addEventListener('click', async () => {
  const template_nombre = document.getElementById('templateNombre').value.trim();
  const idioma = document.getElementById('templateIdioma').value.trim() || 'es';
  const contacto_ids = Array.from(seleccionados);
  const box = document.getElementById('campanaProgreso');
  const individual = document.getElementById('checkFechaIndividual').checked;
  const fechaProgramada = document.getElementById('inputFechaProgramada').value;

  if (!template_nombre) {
    mostrarErrorEnvio(box, 'Escribe el nombre exacto de la plantilla (paso 1).', document.getElementById('templateNombre'));
    return;
  }
  if (contacto_ids.length === 0) {
    mostrarErrorEnvio(box, 'No hay contactos seleccionados. Elígelos en la pestaña "Contactos" y vuelve aquí.');
    return;
  }
  const flowBoton = document.getElementById('checkFlowBoton').checked;
  const flowActionData = leerFlowActionData(document.getElementById('inputFlowActionData'));
  if (flowBoton && !flowActionData.ok) {
    mostrarErrorEnvio(box, 'El JSON de "Datos para la primera pantalla del formulario" no es válido. Déjalo vacío si no lo necesitas.', document.getElementById('inputFlowActionData'));
    return;
  }

  const errorParam = validarParametrosCliente(parametros);
  if (errorParam) {
    mostrarErrorEnvio(box, errorParam.mensaje, document.querySelectorAll(`#parametrosLista ${errorParam.selector}`)[errorParam.idx]);
    return;
  }
  const elegidos = contactos.filter((c) => seleccionados.has(c.id));
  const analisis = analizarEnvio(elegidos, parametros, individual);
  if (analisis.enviables.length === 0) {
    const motivos = [];
    if (analisis.sinDato.length > 0) motivos.push(`${analisis.sinDato.length} no tienen el dato de algún parámetro`);
    if (analisis.sinFecha.length > 0) motivos.push(`${analisis.sinFecha.length} no tienen fecha de envío propia`);
    mostrarErrorEnvio(box, `Ningún contacto seleccionado se puede enviar: ${motivos.join(' y ')}. Revisa los parámetros (paso 2)${individual ? ' o las fechas en la pestaña "Contactos"' : ''}.`);
    return;
  }
  box.classList.add('hidden');

  // Solo los que se pueden enviar de verdad cuentan para la cuota o el saldo.
  const idsEnviables = analisis.enviables.map((c) => c.id);

  // Cliente con plan: si la campaña pide más de lo que queda de cuota, no
  // se reparte solo con créditos — se avisa y se deja elegir entre
  // recargar o mandar solo a los que entran (ver mostrarModalCuota).
  const categoriaCampana = document.getElementById('selectCategoriaCampana').value;
  if (misPlan?.aplica) {
    const disponibles = misPlan.contactosQueEntran[categoriaCampana] || 0;
    if (idsEnviables.length > disponibles) {
      mostrarModalCuota({
        disponibles,
        categoria: categoriaCampana,
        solicitados: idsEnviables.length,
        onEnviarParcial: () => continuarEnvioCampana(idsEnviables.slice(0, disponibles), { template_nombre, idioma, individual, fechaProgramada, flowBoton, flowActionData, categoriaCampana }),
      });
      return;
    }
  }

  const recurrente = document.getElementById('checkRecurrenteMensual').checked;
  const confirmado = await confirmarEnModal({
    cuerpoHtml: htmlResumenEnvio({ template_nombre, idioma, cuerpo: plantillaCuerpoActual, lista: parametros, individual, fechaProgramada, recurrente, analisis }),
    textoConfirmar: individual || fechaProgramada
      ? `Programar para ${analisis.enviables.length} ${analisis.enviables.length === 1 ? 'contacto' : 'contactos'}`
      : `Enviar a ${analisis.enviables.length} ${analisis.enviables.length === 1 ? 'contacto' : 'contactos'}`,
  });
  if (!confirmado) return;

  continuarEnvioCampana(contacto_ids, { template_nombre, idioma, individual, fechaProgramada, flowBoton, flowActionData, categoriaCampana });
});

/** Muestra el modal de "cuota insuficiente" con las opciones Recargar / Enviar mensajes / Cancelar. */
function mostrarModalCuota({ disponibles, categoria, solicitados, onEnviarParcial }) {
  const modal = document.getElementById('modalCuotaPlan');
  document.getElementById('modalCuotaPlanTexto').textContent =
    `Te quedan ${disponibles} mensaje(s) disponibles este mes en tu plan. Puedes recargar tu plan o enviar solo a esos ${disponibles} contactos.`;

  const btnEnviar = document.getElementById('modalCuotaPlanEnviar');
  btnEnviar.textContent = disponibles > 0 ? `Enviar a ${disponibles}` : 'Enviar mensajes';
  btnEnviar.classList.toggle('hidden', disponibles <= 0);

  const linkRecargar = document.getElementById('modalCuotaPlanRecargar');
  linkRecargar.href = linkWhatsapp(
    `Hola, quiero recargar/ampliar mi plan de mensajes${misPlan?.plan ? ` ${misPlan.plan.nombre}` : ''}. ` +
    `Intento enviar una campaña${solicitados ? ` a ${solicitados} contactos` : ''} y solo me quedan ${disponibles} mensajes este mes.`,
  );

  modal.classList.remove('hidden');
  const cerrar = () => modal.classList.add('hidden');
  document.getElementById('modalCuotaPlanCancelar').onclick = cerrar;
  document.getElementById('modalCuotaPlanRecargar').onclick = () => setTimeout(cerrar, 0);
  btnEnviar.onclick = () => {
    cerrar();
    onEnviarParcial();
  };
}

/** Arma el FormData y manda la campaña — separado del handler de click para poder reusarlo desde el modal de cuota con una lista de contactos recortada. */
async function continuarEnvioCampana(contacto_ids, { template_nombre, idioma, individual, fechaProgramada, flowBoton, flowActionData, categoriaCampana }) {
  const box = document.getElementById('campanaProgreso');
  const btn = document.getElementById('btnEnviarCampana');
  btn.disabled = true;
  btn.classList.add('is-loading');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = individual ? 'Creando recordatorios…' : 'Iniciando envío…';

  try {
    const formData = new FormData();
    formData.append('template_nombre', template_nombre);
    formData.append('idioma', idioma);
    formData.append('contacto_ids', JSON.stringify(contacto_ids));
    formData.append('parametros', JSON.stringify(parametros));
    if (individual) {
      formData.append('individual', 'true');
    } else if (fechaProgramada) {
      formData.append('fecha_programada', fechaProgramada);
    }
    if (document.getElementById('checkRecurrenteMensual').checked) {
      formData.append('recurrente_mensual', 'true');
    }
    if (flowBoton) {
      formData.append('flow_boton', 'true');
      if (flowActionData.valor) formData.append('flow_action_data', flowActionData.valor);
    }
    if (!esClienteAdmin) {
      formData.append('categoria_plantilla', categoriaCampana);
    }
    const archivoImagen = document.getElementById('templateImagen').files[0];
    if (archivoImagen) formData.append('imagen', archivoImagen);

    const res = await fetch('/api/campanas', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) {
      if (data.error === 'cuota_insuficiente') {
        box.classList.add('hidden');
        btn.disabled = false;
        btn.classList.remove('is-loading');
        mostrarModalCuota({
          disponibles: data.contactosDisponibles || 0,
          categoria: categoriaCampana,
          solicitados: contacto_ids.length,
          onEnviarParcial: () => continuarEnvioCampana(contacto_ids.slice(0, data.contactosDisponibles || 0), { template_nombre, idioma, individual, fechaProgramada, flowBoton, flowActionData, categoriaCampana }),
        });
        return;
      }
      throw new Error(data.error || 'Error al crear la campaña');
    }

    btn.classList.remove('is-loading');
    if (guia.activa) refrescarDatosGuia();

    if (individual) {
      const hayOmitidos = data.omitidos.length > 0 || (data.omitidos_parametros || []).length > 0;
      box.classList.add(hayOmitidos ? 'error' : 'ok');
      let texto = `Se crearon ${data.creadas} envíos individuales de ${data.total} contactos. Cada uno sale en su propia fecha: revísalos en "Historial".`;
      if (data.omitidos.length > 0) {
        texto += `\nOmitidos (sin fecha de envío propia): ${listaCorta(data.omitidos)}`;
      }
      texto += textoOmitidosParametros(data.omitidos_parametros);
      box.textContent = texto;
      btn.disabled = false;
    } else if (data.programada) {
      box.classList.add('ok');
      box.textContent = `Campaña programada para ${new Date(fechaProgramada).toLocaleString('es-CO')}. Se mandará sola llegado el momento — revisa "Historial".`;
      btn.disabled = false;
    } else {
      pollProgresoCampana(data.campana_id, data.total, box, btn);
    }
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
}

/** Trae el saldo/costos de créditos del cliente logueado (no-op si es admin o si tiene plan). */
async function cargarMisCreditos() {
  const res = await fetch('/api/creditos');
  const data = await res.json();
  if (!data.aplica) {
    misCreditos = null;
    document.getElementById('bloqueCreditosCampana').classList.add('hidden');
    actualizarChipSaldo();
    return;
  }
  misCreditos = data;
  document.getElementById('bloqueCreditosCampana').classList.remove('hidden');
  document.getElementById('notaCostoCampana').textContent = 'El costo por mensaje varía si la plantilla lleva imagen o video adjunto (arriba). El estimado es en pesos, sin IVA — el 19% se muestra aparte como referencia, no se descuenta del saldo.';
  actualizarEstimadoCreditos();
  actualizarChipSaldo();
}

// ==================== CHIP DE SALDO (HEADER) ====================

let chipSaldoUltimoValor = null; // último número mostrado — de ahí arranca la animación
let chipSaldoAnimacion = null;

/** Hace "correr" el número desde `desde` hasta `hasta` en vez de saltar. */
function animarNumeroChip(elemento, desde, hasta, formato) {
  if (chipSaldoAnimacion) cancelAnimationFrame(chipSaldoAnimacion);
  const sinAnimacion = window.matchMedia('(prefers-reduced-motion: reduce)').matches || desde === hasta;
  if (sinAnimacion) {
    elemento.textContent = formato(hasta);
    return;
  }
  const duracion = 600;
  const inicio = performance.now();
  const paso = (ahora) => {
    const t = Math.min(1, (ahora - inicio) / duracion);
    const suave = 1 - Math.pow(1 - t, 3); // easeOutCubic
    elemento.textContent = formato(Math.round(desde + (hasta - desde) * suave));
    chipSaldoAnimacion = t < 1 ? requestAnimationFrame(paso) : null;
  };
  chipSaldoAnimacion = requestAnimationFrame(paso);
}

/**
 * Pinta el chip del header con lo que le queda al cliente independiente:
 * mensajes del plan (+ barra de cuota) o saldo en $ si usa créditos. Oculto
 * para el admin o si no tiene ni plan ni créditos. Se llama cada vez que se
 * recarga el plan/saldo, así baja en vivo mientras se envía una campaña.
 */
function actualizarChipSaldo() {
  const chip = document.getElementById('chipSaldo');
  if (!chip) return;

  let valor;
  let formato;
  let etiqueta;
  let detalle;
  let fraccion = null; // 0..1 de la cuota que queda (solo plan)
  let bajo = false;
  let vacio = false;

  if (!esClienteAdmin && misPlan?.aplica) {
    valor = misPlan.contactosQueEntran.MARKETING;
    const total = misPlan.plan.mensajes_mes;
    formato = (n) => `${n.toLocaleString('es-CO')} ${n === 1 ? 'mensaje' : 'mensajes'}`;
    etiqueta = 'disponibles';
    detalle = `Plan ${misPlan.plan.nombre} · ${valor.toLocaleString('es-CO')} de ${total.toLocaleString('es-CO')} mensajes este mes`;
    fraccion = total > 0 ? Math.max(0, Math.min(1, misPlan.mediosLibres / total)) : 0;
    vacio = valor <= 0;
    bajo = !vacio && fraccion < 0.15;
  } else if (!esClienteAdmin && misCreditos?.aplica) {
    valor = misCreditos.creditos;
    formato = (n) => `$${n.toLocaleString('es-CO')}`;
    etiqueta = 'saldo';
    detalle = `Saldo disponible: $${valor.toLocaleString('es-CO')} COP`;
    const costoBase = misCreditos.costos?.UTILITY?.TEXTO || misCreditos.costos?.MARKETING?.TEXTO || 0;
    vacio = valor <= 0;
    bajo = !vacio && costoBase > 0 && valor < costoBase * 10;
  } else {
    chip.classList.add('hidden');
    chipSaldoUltimoValor = null;
    return;
  }

  chip.classList.remove('hidden');
  chip.classList.toggle('sin-barra', fraccion === null);
  chip.classList.toggle('is-bajo', bajo);
  chip.classList.toggle('is-vacio', vacio);
  chip.title = detalle;
  document.getElementById('chipSaldoLabel').textContent = etiqueta;
  document.getElementById('chipSaldoBarra').firstElementChild.style.width = `${Math.round((fraccion ?? 0) * 100)}%`;

  const elValor = document.getElementById('chipSaldoValor');
  const anterior = chipSaldoUltimoValor ?? valor;
  animarNumeroChip(elValor, anterior, valor, formato);
  if (valor < anterior) {
    chip.classList.remove('is-bajando');
    void chip.offsetWidth; // reinicia la animación si baja varias veces seguidas
    chip.classList.add('is-bajando');
    setTimeout(() => chip.classList.remove('is-bajando'), 500);
  }
  chipSaldoUltimoValor = valor;
}

document.getElementById('chipSaldo')?.addEventListener('click', () => {
  if (chipSaldoUltimoValor !== null && chipSaldoUltimoValor <= 0 && !misPlan?.aplica) {
    window.open('/planes.html', '_blank', 'noopener');
    return;
  }
  document.querySelector('.tab-btn[data-tab="plantillas"]')?.click();
});

async function refrescarEstadoCobro() {
  if (esClienteAdmin) return;
  if (misPlan?.aplica) {
    await cargarMiPlan();
    return;
  }
  await cargarMisCreditos();
}

function iniciarRefrescoEstadoCobro() {
  if (refrescoSaldoProgramado) return;
  refrescoSaldoProgramado = setInterval(() => {
    if (document.hidden) return;
    refrescarEstadoCobro();
  }, 30000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refrescarEstadoCobro();
  });
  window.addEventListener('focus', () => {
    refrescarEstadoCobro();
  });
}

/** Trae la cuota del plan mensual del cliente logueado (no-op si no tiene plan asignado). */
async function cargarMiPlan() {
  const res = await fetch('/api/plan');
  const data = await res.json();
  if (!data.aplica) {
    misPlan = null;
    document.getElementById('cardMiPlan').classList.add('hidden');
    actualizarChipSaldo();
    return;
  }
  misPlan = data;
  // A un cliente con plan ya no le mostramos la tarjeta "Plan" de "Nueva
  // campaña" (categoría + estimado) — con la regla de "todo vale igual" no
  // le aporta nada verla. El <select> de categoría sigue en el DOM oculto,
  // así que la campaña se sigue mandando con una categoría válida por
  // detrás (el backend la sigue pidiendo, pero ya no afecta el costo).
  document.getElementById('bloqueCreditosCampana').classList.add('hidden');

  document.getElementById('cardMiPlan').classList.remove('hidden');
  document.getElementById('miPlanNombre').textContent = misPlan.plan.nombre;
  document.getElementById('miPlanAsignados').textContent = `${misPlan.plan.mensajes_mes} mensajes/mes`;
  const disponibles = misPlan.contactosQueEntran.MARKETING;
  document.getElementById('miPlanDisponibles').textContent = `${disponibles} mensajes`;

  // Se le acabó la cuota del mes — el botón grande lo manda por WhatsApp a
  // pedir que le renueven/amplíen el plan (no hay pasarela de pagos
  // todavía, es 100% manual por el admin).
  const btnRestaurar = document.getElementById('btnRestaurarPlan');
  btnRestaurar.classList.toggle('hidden', disponibles > 0);
  btnRestaurar.href = linkWhatsapp(
    `Hola, ya usé los ${misPlan.plan.mensajes_mes} mensajes de mi plan ${misPlan.plan.nombre} este mes y quiero restaurarlo o ampliarlo.`,
  );
  actualizarChipSaldo();
}

/** Mismo criterio que `tipoEncabezado` del server: null = texto plano. */
const EXTENSIONES_VIDEO_ENCABEZADO = ['.mp4', '.3gp', '.3gpp'];
function tipoEncabezadoSeleccionado() {
  const archivo = document.getElementById('templateImagen')?.files?.[0];
  if (!archivo) return null;
  const ext = archivo.name.slice(archivo.name.lastIndexOf('.')).toLowerCase();
  return EXTENSIONES_VIDEO_ENCABEZADO.includes(ext) ? 'video' : 'image';
}

/** Recalcula el estimado en "Nueva campaña" — en pesos si el cliente usa créditos, en mensajes de cuota si tiene plan. */
function actualizarEstimadoCreditos() {
  const texto = document.getElementById('estimadoCreditosCampana');
  if (!texto) return;
  const categoria = document.getElementById('selectCategoriaCampana').value;

  if (misPlan?.aplica) {
    const disponibles = misPlan.contactosQueEntran[categoria] || 0;
    const alcanza = seleccionados.size <= disponibles;
    texto.textContent = `Te quedan ${disponibles} mensaje(s) disponibles este mes en el plan ${misPlan.plan.nombre}.${
      seleccionados.size > 0 ? ` Elegiste ${seleccionados.size} contacto(s)${alcanza ? '' : ' — no alcanza, te va a avisar al enviar'}.` : ''
    }`;
    texto.classList.toggle('error-text', seleccionados.size > 0 && !alcanza);
    return;
  }

  if (!misCreditos) return;
  let costoUnitario = 0;
  if (categoria === 'AUTHENTICATION') {
    costoUnitario = misCreditos.costos.AUTHENTICATION || 0;
  } else {
    const tipo = tipoEncabezadoSeleccionado();
    const clave = tipo === 'video' ? 'VIDEO' : tipo === 'image' ? 'IMAGEN' : 'TEXTO';
    costoUnitario = misCreditos.costos[categoria]?.[clave] || 0;
  }
  const total = costoUnitario * seleccionados.size;
  const conIva = Math.round(total * (1 + (misCreditos.ivaPorcentaje || 0)));
  const restante = misCreditos.creditos - total;
  texto.textContent = `${seleccionados.size} contacto(s) × $${costoUnitario} = $${total} (+ IVA 19% = $${conIva} si se factura). Saldo actual: $${misCreditos.creditos}${
    total > 0 ? ` — te quedarían $${restante}${restante < 0 ? ' (no te alcanza)' : ''}` : ''
  }.`;
  texto.classList.toggle('error-text', restante < 0);
}

document.getElementById('selectCategoriaCampana').addEventListener('change', actualizarEstimadoCreditos);
document.getElementById('templateImagen').addEventListener('change', actualizarEstimadoCreditos);
document.getElementById('templateImagen').addEventListener('change', (e) => {
  document.getElementById('templateImagenNombre').textContent = e.target.files[0]?.name || 'Ningún archivo seleccionado';
});

/** `paramsCliente`: query string opcional (ej: `?cliente_id=5`) cuando se está polleando la campaña de una empresa en vez de la cuenta propia. */
async function pollProgresoCampana(campanaId, total, box, btn, paramsCliente = '') {
  const interval = setInterval(async () => {
    const res = await fetch(`/api/campanas/${campanaId}${paramsCliente}`);
    const data = await res.json();
    const c = data.campana;
    const procesados = c.enviados + c.fallidos;

    box.textContent = `Procesando: ${procesados} / ${total} (✓ ${c.enviados} enviados, ✕ ${c.fallidos} fallidos)`;

    // El servidor descuenta mensaje a mensaje — refrescamos el saldo en cada
    // tick para que el chip del header vaya bajando mientras se envía.
    if (c.estado !== 'completada') refrescarEstadoCobro();

    if (c.estado === 'completada') {
      clearInterval(interval);
      box.classList.add(c.fallidos > 0 ? 'error' : 'ok');
      box.textContent = `Listo. ✓ ${c.enviados} enviados, ✕ ${c.fallidos} fallidos de ${total}. Revisa el detalle en "Historial".`;
      btn.disabled = false;
      refrescarEstadoCobro();
    }
  }, 1500);
}

// ==================== HISTORIAL ====================

let campanas = [];
const campanasSeleccionadas = new Set();

/**
 * SQLite guarda las fechas con `datetime('now')`, o sea UTC en formato
 * 'YYYY-MM-DD HH:MM:SS'. Sin la 'T' y la 'Z' el navegador lo interpreta
 * como hora LOCAL y muestra la campaña corrida varias horas (y a veces
 * en otro día). Como las facturas se emiten por período, esto tiene que
 * estar bien acá y en el PDF (ver `parsearFecha` en facturacion.js).
 */
function parsearFechaUtc(texto) {
  if (!texto) return null;
  const normalizado = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(texto)
    ? `${texto.replace(' ', 'T')}Z`
    : texto;
  const fecha = new Date(normalizado);
  return Number.isNaN(fecha.getTime()) ? null : fecha;
}

const dosDigitos = (valor) => String(valor).padStart(2, '0');

/**
 * `toLocaleString('es-CO')` devuelve "23/7/2026, 1:05:00 p. m.", que en
 * la columna de fecha ocupa tres renglones y desborda la tabla. Este
 * formato fijo entra en uno solo.
 */
function formatearFechaHora(texto) {
  const fecha = parsearFechaUtc(texto);
  if (!fecha) return '—';
  return `${formatearFechaCorta(texto)} ${dosDigitos(fecha.getHours())}:${dosDigitos(fecha.getMinutes())}`;
}

function formatearFechaCorta(texto) {
  const fecha = parsearFechaUtc(texto);
  if (!fecha) return '—';
  return `${dosDigitos(fecha.getDate())}/${dosDigitos(fecha.getMonth() + 1)}/${fecha.getFullYear()}`;
}

/**
 * Entrada a la pestaña. La lista de clientes facturables se carga
 * primero porque define a cuál cliente apuntan las demás llamadas
 * (`paramsClienteFacturacion`), y solo hace falta una vez por sesión.
 */
async function abrirHistorial() {
  if (!facturacionConfig) await cargarClientesFacturables();
  await cargarCampanas();
  cargarFacturas();
}

/**
 * Mientras haya alguna campaña en 'procesando' (una programada que ya
 * arrancó a mandar sola, o un envío en curso desde otra pestaña/sesión),
 * se sigue refrescando la lista sola cada 2s — mismo criterio que
 * `pollProgresoCampana` para un envío inmediato, pero a nivel de toda la
 * tabla porque acá no hay un único `campanaId` que observar. Se corta
 * sola en cuanto no queda nada en curso, y el `timeout` guardado evita
 * que se dupare la cadena si `cargarCampanas()` se llama desde otro lado
 * (cambio de cliente, etc.) mientras ya hay una corriendo.
 */
let refrescoCampanasProgramado = null;

async function cargarCampanas() {
  const res = await fetch(`/api/campanas${paramsClienteFacturacion()}`);
  const data = await res.json();
  campanas = data.campanas;

  // Una campaña que ya no está no puede seguir seleccionada (pasa al
  // cambiar de cliente en el selector de admin).
  const idsVigentes = new Set(campanas.map((c) => c.id));
  for (const id of campanasSeleccionadas) {
    if (!idsVigentes.has(id)) campanasSeleccionadas.delete(id);
  }

  renderCampanas();

  const hayEnCurso = campanas.some((c) => c.estado === 'procesando');
  if (hayEnCurso && !refrescoCampanasProgramado) {
    refrescoCampanasProgramado = setTimeout(() => {
      refrescoCampanasProgramado = null;
      if (document.getElementById('tab-historial').classList.contains('active')) {
        cargarCampanas();
      }
    }, 2000);
  }
}

function renderCampanas() {
  const tbody = document.getElementById('tablaCampanas');
  tbody.innerHTML = '';

  if (campanas.length === 0) {
    tbody.innerHTML = `
      <tr><td colspan="10">
        <div class="empty-state">Todavía no enviaste ninguna campaña.</div>
      </td></tr>
    `;
    actualizarSeleccionCampanas();
    return;
  }

  campanas.forEach((c) => {
    const tr = document.createElement('tr');
    const checked = campanasSeleccionadas.has(c.id) ? 'checked' : '';
    tr.innerHTML = `
      <td><input type="checkbox" data-campana="${c.id}" ${checked} aria-label="Seleccionar campaña ${c.id}" /></td>
      <td>${c.id}</td>
      <td>${escapeHtml(c.template_nombre)}${c.origen === 'api' ? ' <span class="badge badge-api" title="Enviada por la API">API</span>' : c.origen === 'direct_send' ? ' <span class="badge badge-api" title="Enviada desde Send (beta)">Send beta</span>' : ''}</td>
      <td>${formatearFechaHora(c.creado_en)}</td>
      <td>
        <span class="estado-pill estado-${c.estado}">${c.estado}${c.recurrente_mensual ? ' 🔁' : ''}</span>
        ${c.estado === 'programada' && c.fecha_programada ? `<div class="muted" style="margin-top:4px;font-size:11px;">Para: ${formatearFechaHora(c.fecha_programada)}</div>` : ''}
      </td>
      <td>${c.enviados}</td>
      <td>${c.entregados}</td>
      <td>${c.leidos}</td>
      <td>${c.fallidos}</td>
      <td>
        <button class="btn btn-sm btn-outline" data-ver="${c.id}">${ICONO_VER} Ver detalle</button>
        ${c.estado === 'programada' ? `<button class="btn btn-sm btn-danger" data-cancelar="${c.id}">Cancelar</button>` : ''}
      </td>
    `;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll('[data-ver]').forEach((btn) => {
    btn.addEventListener('click', () => verDetalleCampana(Number(btn.dataset.ver)));
  });
  tbody.querySelectorAll('[data-cancelar]').forEach((btn) => {
    btn.addEventListener('click', () => cancelarCampana(Number(btn.dataset.cancelar)));
  });
  tbody.querySelectorAll('[data-campana]').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = Number(e.target.dataset.campana);
      if (e.target.checked) campanasSeleccionadas.add(id);
      else campanasSeleccionadas.delete(id);
      actualizarSeleccionCampanas();
    });
  });

  actualizarSeleccionCampanas();
}

function actualizarSeleccionCampanas() {
  const total = campanasSeleccionadas.size;
  document.getElementById('campanasSeleccionadasCount').textContent =
    total === 1 ? '1 seleccionada' : `${total} seleccionadas`;

  const enviadosSeleccionados = campanas
    .filter((c) => campanasSeleccionadas.has(c.id))
    .reduce((acumulado, c) => acumulado + (c.enviados || 0), 0);

  for (const id of ['btnEstadisticas', 'btnReportePdf', 'btnHistorialPdf', 'btnGenerarFactura']) {
    document.getElementById(id).disabled = total === 0;
  }
  document.getElementById('btnGenerarFactura').disabled = total === 0 || enviadosSeleccionados === 0;
}

document.getElementById('btnSeleccionarCampanas').addEventListener('click', () => {
  const todasSeleccionadas = campanas.length > 0 && campanas.every((c) => campanasSeleccionadas.has(c.id));
  campanasSeleccionadas.clear();
  if (!todasSeleccionadas) campanas.forEach((c) => campanasSeleccionadas.add(c.id));
  renderCampanas();
});

async function verDetalleCampana(id) {
  const res = await fetch(`/api/campanas/${id}/envios${paramsClienteFacturacion()}`);
  const data = await res.json();
  document.getElementById('detalleCampana').classList.remove('hidden');
  document.getElementById('detalleCampanaId').textContent = `#${id}`;
  const tbody = document.getElementById('tablaEnvios');
  tbody.innerHTML = '';
  data.envios.forEach((e) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${e.telefono}</td>
      <td>${e.nombre || '-'}</td>
      <td><span class="estado-pill estado-${e.estado}">${e.estado}</span></td>
      <td>${e.error || (e.wa_message_id ? `id: ${e.wa_message_id}` : '-')}</td>
    `;
    tbody.appendChild(tr);
  });
}

/** Cancela una campaña todavía no disparada (solo tiene sentido en estado 'programada') — si era mensual, corta la cadena. */
async function cancelarCampana(id) {
  if (!confirm('¿Cancelar esta campaña programada? No se va a mandar (ni a repetirse el próximo mes, si era mensual).')) return;
  const res = await fetch(`/api/campanas/${id}/cancelar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cliente_id: esAdminFacturacion && facturacionConfig ? facturacionConfig.cliente_id : undefined }),
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'No se pudo cancelar la campaña');
    return;
  }
  cargarCampanas();
}

// ==================== FACTURACIÓN ====================
//
// Regla de cobro (misma que aplica el servidor): se cobra POR MENSAJE
// ENVIADO. Los fallidos no se cobran; entregado y leído son estados
// posteriores del mismo mensaje ya enviado y no cambian el importe.

let facturacionConfig = null; // tarifa/moneda/IVA del cliente elegido
let clientesFacturables = [];
let esAdminFacturacion = false;

/** Query string con el cliente elegido — vacío cuando es el propio. */
function paramsClienteFacturacion() {
  if (!esAdminFacturacion || !facturacionConfig) return '';
  return `?cliente_id=${encodeURIComponent(facturacionConfig.cliente_id)}`;
}

function idsSeleccionados() {
  return Array.from(campanasSeleccionadas).sort((a, b) => a - b);
}

function mostrarResultadoFacturacion(mensaje, tipo) {
  const box = document.getElementById('facturacionResultado');
  box.classList.remove('hidden', 'error', 'ok');
  if (tipo) box.classList.add(tipo);
  box.textContent = mensaje;
}

const MONEDAS_SIN_DECIMALES = new Set(['COP', 'CLP', 'PYG', 'JPY', 'KRW', 'ARS', 'VES']);

function formatearMoneda(valor, moneda = 'COP', conCodigo = true) {
  const decimales = MONEDAS_SIN_DECIMALES.has(moneda) ? 0 : 2;
  const numero = Number(valor) || 0;
  const texto = numero.toLocaleString('es-CO', {
    minimumFractionDigits: decimales,
    maximumFractionDigits: decimales,
  });
  return `$ ${texto}${conCodigo ? ` ${moneda}` : ''}`;
}

function formatearTarifa(valor, moneda = 'COP') {
  const numero = Number(valor) || 0;
  const decimales = Number.isInteger(numero) ? (MONEDAS_SIN_DECIMALES.has(moneda) ? 0 : 2) : 2;
  return `$ ${numero.toLocaleString('es-CO', {
    minimumFractionDigits: decimales,
    maximumFractionDigits: decimales,
  })} ${moneda}`;
}

function formatearNumero(valor) {
  return (Number(valor) || 0).toLocaleString('es-CO');
}

function formatearPorcentaje(parte, total) {
  if (!total) return '—';
  return `${((parte / total) * 100).toFixed(1).replace('.', ',')}%`;
}

// ---- Carga inicial: clientes facturables + config del elegido ----

async function cargarClientesFacturables() {
  const res = await fetch('/api/facturacion/clientes');
  if (!res.ok) return;
  const data = await res.json();
  esAdminFacturacion = Boolean(data.es_admin);
  clientesFacturables = data.clientes || [];

  const contenedor = document.getElementById('selectorClienteFacturar');
  const select = document.getElementById('clienteFacturar');

  if (!esAdminFacturacion || clientesFacturables.length <= 1) {
    contenedor.classList.add('hidden');
    facturacionConfig = clientesFacturables[0] || null;
  } else {
    contenedor.classList.remove('hidden');
    select.innerHTML = clientesFacturables
      .map((c) => `<option value="${c.cliente_id}">${escapeHtml(c.nombre_negocio || c.email)}</option>`)
      .join('');
    const elegido = facturacionConfig
      ? clientesFacturables.find((c) => c.cliente_id === facturacionConfig.cliente_id)
      : null;
    facturacionConfig = elegido || clientesFacturables[0];
    select.value = String(facturacionConfig.cliente_id);
  }

  renderResumenTarifa();
}

function renderResumenTarifa() {
  const span = document.getElementById('tarifaResumen');
  if (!facturacionConfig) {
    span.textContent = '';
    return;
  }
  const { tarifa_por_mensaje: tarifa, moneda, iva_porcentaje: iva } = facturacionConfig;
  span.textContent = tarifa > 0
    ? `Tarifa: ${formatearTarifa(tarifa, moneda)} por mensaje enviado${iva > 0 ? ` · IVA ${iva}%` : ''}`
    : 'Sin tarifa configurada — definila antes de facturar.';
}

document.getElementById('clienteFacturar').addEventListener('change', async (e) => {
  const id = Number(e.target.value);
  facturacionConfig = clientesFacturables.find((c) => c.cliente_id === id) || facturacionConfig;
  campanasSeleccionadas.clear();
  document.getElementById('cardEstadisticas').classList.add('hidden');
  document.getElementById('detalleCampana').classList.add('hidden');
  document.getElementById('facturacionResultado').classList.add('hidden');
  renderResumenTarifa();
  await cargarCampanas();
  cargarFacturas();
});

// ---- Configuración de tarifa ----

document.getElementById('btnConfigTarifa').addEventListener('click', () => {
  const card = document.getElementById('cardTarifa');
  card.classList.toggle('hidden');
  if (card.classList.contains('hidden') || !facturacionConfig) return;

  document.getElementById('tarifaPorMensaje').value = facturacionConfig.tarifa_por_mensaje || '';
  document.getElementById('tarifaMoneda').value = facturacionConfig.moneda || 'COP';
  document.getElementById('tarifaIva').value = facturacionConfig.iva_porcentaje || 0;
  document.getElementById('tarifaNit').value = facturacionConfig.nit || '';
  document.getElementById('tarifaDireccion').value = facturacionConfig.direccion_fiscal || '';
  document.getElementById('tarifaCiudad').value = facturacionConfig.ciudad || '';
  document.getElementById('tarifaTelefono').value = facturacionConfig.telefono_contacto || '';
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

document.getElementById('btnCerrarTarifa').addEventListener('click', () => {
  document.getElementById('cardTarifa').classList.add('hidden');
});

document.getElementById('formTarifa').addEventListener('submit', async (e) => {
  e.preventDefault();
  const box = document.getElementById('tarifaResultado');
  const btn = e.target.querySelector('button[type="submit"]');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Guardando…';
  btn.disabled = true;

  try {
    const res = await fetch('/api/facturacion/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cliente_id: facturacionConfig?.cliente_id,
        tarifa_por_mensaje: document.getElementById('tarifaPorMensaje').value,
        moneda: document.getElementById('tarifaMoneda').value,
        iva_porcentaje: document.getElementById('tarifaIva').value || 0,
        nit: document.getElementById('tarifaNit').value,
        direccion_fiscal: document.getElementById('tarifaDireccion').value,
        ciudad: document.getElementById('tarifaCiudad').value,
        telefono_contacto: document.getElementById('tarifaTelefono').value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo guardar la tarifa');

    facturacionConfig = data.config;
    clientesFacturables = clientesFacturables.map((c) =>
      c.cliente_id === data.config.cliente_id ? data.config : c
    );
    renderResumenTarifa();
    actualizarSeleccionCampanas();
    box.classList.add('ok');
    box.textContent = 'Tarifa guardada.';
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---- Estadísticas ----

document.getElementById('btnCerrarEstadisticas').addEventListener('click', () => {
  document.getElementById('cardEstadisticas').classList.add('hidden');
});

document.getElementById('btnEstadisticas').addEventListener('click', async () => {
  const ids = idsSeleccionados();
  if (ids.length === 0) return;

  const btn = document.getElementById('btnEstadisticas');
  btn.disabled = true;
  btn.classList.add('is-loading');
  try {
    const res = await fetch('/api/facturacion/estadisticas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cliente_id: facturacionConfig?.cliente_id, campana_ids: ids }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudieron calcular las estadísticas');

    facturacionConfig = data.config;
    renderResumenTarifa();
    renderEstadisticas(data.resumen);
    document.getElementById('facturacionResultado').classList.add('hidden');
  } catch (err) {
    mostrarResultadoFacturacion(err.message, 'error');
  } finally {
    btn.classList.remove('is-loading');
    actualizarSeleccionCampanas();
  }
});

function renderEstadisticas(resumen) {
  const { totales, detalle, moneda } = resumen;
  document.getElementById('cardEstadisticas').classList.remove('hidden');

  const kpis = [
    { etiqueta: 'Campañas', valor: formatearNumero(totales.campanas), detalle: `${formatearNumero(totales.contactos)} contactos apuntados` },
    { etiqueta: 'Mensajes enviados', valor: formatearNumero(totales.mensajes_facturables), detalle: 'Base de facturación', acento: 'azul' },
    { etiqueta: 'Entregados', valor: formatearNumero(totales.entregados), detalle: formatearPorcentaje(totales.entregados, totales.mensajes_facturables) + ' de los enviados' },
    { etiqueta: 'Leídos', valor: formatearNumero(totales.leidos), detalle: formatearPorcentaje(totales.leidos, totales.mensajes_facturables) + ' de los enviados' },
    { etiqueta: 'Fallidos', valor: formatearNumero(totales.fallidos), detalle: 'No se cobran', acento: 'rojo' },
    { etiqueta: 'Total a facturar', valor: formatearMoneda(resumen.total, moneda, false), detalle: `${formatearTarifa(resumen.tarifa, moneda)} × mensaje${resumen.iva_porcentaje > 0 ? ` · IVA ${resumen.iva_porcentaje}%` : ''}`, destacada: true },
  ];

  document.getElementById('kpiGrid').innerHTML = kpis
    .map(
      (kpi) => `
      <div class="kpi${kpi.destacada ? ' kpi-destacada' : ''}${kpi.acento ? ` kpi-${kpi.acento}` : ''}">
        <span class="kpi-etiqueta">${escapeHtml(kpi.etiqueta)}</span>
        <strong class="kpi-valor">${escapeHtml(kpi.valor)}</strong>
        <span class="kpi-detalle">${escapeHtml(kpi.detalle)}</span>
      </div>`
    )
    .join('');

  const barras = [
    { etiqueta: 'Enviados', valor: totales.mensajes_facturables, base: totales.intentos, clase: 'azul' },
    { etiqueta: 'Entregados', valor: totales.entregados, base: totales.mensajes_facturables, clase: 'verde' },
    { etiqueta: 'Leídos', valor: totales.leidos, base: totales.mensajes_facturables, clase: 'azul-oscuro' },
    { etiqueta: 'Fallidos', valor: totales.fallidos, base: totales.intentos, clase: 'rojo' },
  ];

  document.getElementById('embudoStats').innerHTML = barras
    .map((barra) => {
      const proporcion = barra.base > 0 ? Math.min(100, (barra.valor / barra.base) * 100) : 0;
      return `
      <div class="embudo-fila">
        <span class="embudo-etiqueta">${barra.etiqueta}</span>
        <span class="embudo-pista"><span class="embudo-barra embudo-${barra.clase}" style="width: ${proporcion.toFixed(1)}%"></span></span>
        <span class="embudo-valor">${formatearNumero(barra.valor)} <span class="muted">(${formatearPorcentaje(barra.valor, barra.base)})</span></span>
      </div>`;
    })
    .join('');

  document.getElementById('tablaEstadisticas').innerHTML = detalle
    .map(
      (linea) => `
      <tr>
        <td>${linea.campana_id}</td>
        <td>${escapeHtml(linea.template_nombre)}</td>
        <td>${formatearFechaCorta(linea.creado_en)}</td>
        <td><strong>${formatearNumero(linea.enviados)}</strong></td>
        <td>${formatearNumero(linea.entregados)}</td>
        <td>${formatearNumero(linea.leidos)}</td>
        <td class="${linea.fallidos > 0 ? 'texto-error' : ''}">${formatearNumero(linea.fallidos)}</td>
        <td>${formatearMoneda(linea.importe, moneda, false)}</td>
      </tr>`
    )
    .join('');

  document.getElementById('pieEstadisticas').innerHTML = `
    <tr>
      <td colspan="3"><strong>TOTAL</strong></td>
      <td><strong>${formatearNumero(totales.mensajes_facturables)}</strong></td>
      <td>${formatearNumero(totales.entregados)}</td>
      <td>${formatearNumero(totales.leidos)}</td>
      <td>${formatearNumero(totales.fallidos)}</td>
      <td><strong>${formatearMoneda(resumen.subtotal, moneda, false)}</strong></td>
    </tr>
  `;

  document.getElementById('cardEstadisticas').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ==================== ENCUESTAS (respuestas de WhatsApp Flow) ====================

let encuestaCampanas = [];

async function cargarEncuestas() {
  const box = document.getElementById('encuestaResultado');
  box.classList.add('hidden');
  try {
    const res = await fetch('/api/flow/campanas');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudieron cargar las campañas de formulario');
    encuestaCampanas = data.campanas || [];
  } catch (err) {
    box.classList.remove('hidden');
    box.classList.add('error');
    box.textContent = err.message;
    return;
  }

  const vacia = document.getElementById('encuestaVacia');
  const resumen = document.getElementById('encuestaResumen');
  const select = document.getElementById('selectEncuesta');

  if (encuestaCampanas.length === 0) {
    vacia.classList.remove('hidden');
    resumen.classList.add('hidden');
    select.innerHTML = '';
    document.getElementById('btnDescargarRespuestasCsv').classList.add('hidden');
    return;
  }

  vacia.classList.add('hidden');
  const seleccionActual = select.value;
  select.innerHTML = encuestaCampanas
    .map((c) => `<option value="${c.id}">#${c.id} · ${escapeHtml(c.template_nombre)} · ${c.respondidos}/${c.enviados} respondieron</option>`)
    .join('');
  if (seleccionActual && encuestaCampanas.some((c) => String(c.id) === seleccionActual)) {
    select.value = seleccionActual;
  }
  await cargarEstadisticasEncuesta();
}

async function cargarEstadisticasEncuesta() {
  const select = document.getElementById('selectEncuesta');
  const campanaId = select.value;
  if (!campanaId) return;
  const box = document.getElementById('encuestaResultado');
  const resumen = document.getElementById('encuestaResumen');
  box.classList.add('hidden');

  try {
    const res = await fetch(`/api/flow/estadisticas?campana_id=${encodeURIComponent(campanaId)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudieron cargar las estadísticas');
    renderEstadisticasEncuesta(data);
    resumen.classList.remove('hidden');
    document.getElementById('btnDescargarRespuestasCsv').classList.toggle('hidden', data.respondidos === 0);
  } catch (err) {
    resumen.classList.add('hidden');
    box.classList.remove('hidden');
    box.classList.add('error');
    box.textContent = err.message;
  }
}

function renderEstadisticasEncuesta(data) {
  document.getElementById('encuestaEnviados').textContent = formatearNumero(data.enviados);
  document.getElementById('encuestaRespondidos').textContent = formatearNumero(data.respondidos);
  document.getElementById('encuestaTasa').textContent = `${Math.round((data.tasa || 0) * 100)}%`;

  const cont = document.getElementById('encuestaPreguntas');
  if (!data.preguntas || data.preguntas.length === 0) {
    cont.innerHTML = `<p class="muted">Todavía no llegó ninguna respuesta de este formulario.</p>`;
    return;
  }

  cont.innerHTML = data.preguntas
    .map((p) => {
      if (p.tipo === 'opciones') {
        const barras = p.opciones
          .map((o) => {
            const pct = Math.round((o.pct || 0) * 100);
            return `
              <div class="encuesta-barra">
                <span class="encuesta-barra-valor">${escapeHtml(o.valor)}</span>
                <span class="encuesta-barra-track"><span class="encuesta-barra-fill" style="width:${pct}%"></span></span>
                <span class="encuesta-barra-num">${o.n} · ${pct}%</span>
              </div>`;
          })
          .join('');
        return `<div class="encuesta-pregunta"><h4>${escapeHtml(p.etiqueta)} <span>(${p.total} respuestas)</span></h4>${barras}</div>`;
      }
      const items = p.textos
        .map((t) => `<li>${escapeHtml(t.valor)} <span>— ${escapeHtml(t.nombre || t.telefono)}</span></li>`)
        .join('');
      return `<div class="encuesta-pregunta"><h4>${escapeHtml(p.etiqueta)} <span>(${p.total} respuestas abiertas)</span></h4><ul class="encuesta-textos">${items || '<li class="muted">Sin respuestas todavía</li>'}</ul></div>`;
    })
    .join('');
}

document.getElementById('selectEncuesta').addEventListener('change', cargarEstadisticasEncuesta);
document.getElementById('btnRefrescarEncuesta').addEventListener('click', cargarEncuestas);
document.getElementById('btnDescargarRespuestasCsv').addEventListener('click', (e) => {
  const campanaId = document.getElementById('selectEncuesta').value;
  if (!campanaId) return;
  descargarPdf(
    `/api/flow/respuestas.csv?campana_id=${encodeURIComponent(campanaId)}`,
    `respuestas-formulario-${campanaId}.csv`,
    e.currentTarget
  );
});

// ---- Descargas de PDF ----

/**
 * Los PDF se piden con fetch (no con un `window.open`) para poder
 * mostrar el mensaje de error del servidor si algo sale mal, en vez de
 * abrir una pestaña con un JSON crudo. `opcionesFetch` permite pedirlo
 * por POST (con body) en vez de GET — necesario cuando el parámetro no
 * entra en una URL (ej: cientos de `contacto_ids` se pasan del límite de
 * largo de request que aceptan navegadores/proxies, ver cotización).
 */
async function descargarPdf(url, nombreSugerido, btn, opcionesFetch = {}) {
  btn.disabled = true;
  btn.classList.add('is-loading');
  try {
    const res = await fetch(url, opcionesFetch);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'No se pudo generar el PDF');
    }
    const blob = await res.blob();
    const enlace = document.createElement('a');
    enlace.href = URL.createObjectURL(blob);
    enlace.download = nombreSugerido;
    document.body.appendChild(enlace);
    enlace.click();
    enlace.remove();
    URL.revokeObjectURL(enlace.href);
  } catch (err) {
    mostrarResultadoFacturacion(err.message, 'error');
  } finally {
    btn.classList.remove('is-loading');
    actualizarSeleccionCampanas();
  }
}

document.getElementById('btnReportePdf').addEventListener('click', () => {
  const ids = idsSeleccionados();
  if (ids.length === 0) return;
  const params = new URLSearchParams({ ids: ids.join(',') });
  if (esAdminFacturacion && facturacionConfig) params.set('cliente_id', facturacionConfig.cliente_id);
  descargarPdf(
    `/api/facturacion/reporte.pdf?${params}`,
    `reporte-campanas-${new Date().toISOString().slice(0, 10)}.pdf`,
    document.getElementById('btnReportePdf')
  );
});

document.getElementById('btnHistorialPdf').addEventListener('click', () => {
  const ids = idsSeleccionados();
  if (ids.length === 0) return;
  const params = new URLSearchParams({ ids: ids.join(',') });
  if (esAdminFacturacion && facturacionConfig) params.set('cliente_id', facturacionConfig.cliente_id);
  descargarPdf(
    `/api/facturacion/historial.pdf?${params}`,
    `historial-detallado-${new Date().toISOString().slice(0, 10)}.pdf`,
    document.getElementById('btnHistorialPdf')
  );
});

document.getElementById('btnGenerarFactura').addEventListener('click', async () => {
  const ids = idsSeleccionados();
  if (ids.length === 0) return;

  if (!facturacionConfig || !(facturacionConfig.tarifa_por_mensaje > 0)) {
    mostrarResultadoFacturacion('Configura primero la tarifa por mensaje (botón "Tarifa").', 'error');
    document.getElementById('btnConfigTarifa').click();
    return;
  }

  const enviados = campanas
    .filter((c) => campanasSeleccionadas.has(c.id))
    .reduce((acumulado, c) => acumulado + (c.enviados || 0), 0);
  const estimado = formatearMoneda(
    enviados * facturacionConfig.tarifa_por_mensaje * (1 + (facturacionConfig.iva_porcentaje || 0) / 100),
    facturacionConfig.moneda
  );

  const confirmado = confirm(
    `¿Emitir factura por ${ids.length} campaña(s)?\n\n` +
      `Mensajes enviados a cobrar: ${formatearNumero(enviados)}\n` +
      `Total estimado: ${estimado}\n\n` +
      'Los mensajes fallidos no se incluyen.'
  );
  if (!confirmado) return;

  const notas = prompt('Observaciones para la factura (opcional):', '') ?? '';

  const btn = document.getElementById('btnGenerarFactura');
  btn.disabled = true;
  btn.classList.add('is-loading');
  try {
    const res = await fetch('/api/facturacion/facturas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cliente_id: facturacionConfig?.cliente_id,
        campana_ids: ids,
        notas: notas.trim() || null,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo generar la factura');

    mostrarResultadoFacturacion(
      `Factura ${data.factura.numero} emitida por ${formatearMoneda(data.factura.total, data.factura.moneda)} ` +
        `(${formatearNumero(data.factura.total_mensajes)} mensajes enviados). Descargala en la tabla de abajo.`,
      'ok'
    );
    await cargarFacturas();
    await descargarPdf(
      `/api/facturacion/facturas/${data.factura.id}/pdf`,
      `factura-${data.factura.numero}.pdf`,
      btn
    );
  } catch (err) {
    mostrarResultadoFacturacion(err.message, 'error');
  } finally {
    btn.classList.remove('is-loading');
    actualizarSeleccionCampanas();
  }
});

// ---- Facturas emitidas ----

const ESTADOS_FACTURA = ['emitida', 'pagada', 'anulada'];

async function cargarFacturas() {
  const res = await fetch(`/api/facturacion/facturas${paramsClienteFacturacion()}`);
  if (!res.ok) return;
  const data = await res.json();
  renderFacturas(data.facturas || []);
}

function renderFacturas(facturas) {
  const tbody = document.getElementById('tablaFacturas');
  document.getElementById('totalFacturas').textContent = facturas.length;

  if (facturas.length === 0) {
    tbody.innerHTML = `
      <tr><td colspan="8">
        <div class="empty-state">Todavía no emitiste facturas. Selecciona campañas arriba y usa "Generar factura".</div>
      </td></tr>
    `;
    return;
  }

  tbody.innerHTML = facturas
    .map(
      (f) => `
      <tr class="${f.estado === 'anulada' ? 'fila-anulada' : ''}">
        <td><strong>${escapeHtml(f.numero)}</strong></td>
        <td>${formatearFechaCorta(f.creado_en)}</td>
        <td>${f.periodo_desde ? `${formatearFechaCorta(f.periodo_desde)} – ${formatearFechaCorta(f.periodo_hasta)}` : '—'}</td>
        <td>${f.campana_ids.length}</td>
        <td>${formatearNumero(f.total_mensajes)}</td>
        <td><strong>${formatearMoneda(f.total, f.moneda)}</strong></td>
        <td>
          <select data-factura-estado="${f.id}" class="estado-factura-select">
            ${ESTADOS_FACTURA.map((op) => `<option value="${op}" ${op === f.estado ? 'selected' : ''}>${op}</option>`).join('')}
          </select>
        </td>
        <td><button class="btn btn-sm btn-outline" data-factura-pdf="${f.id}" data-numero="${escapeHtml(f.numero)}">Descargar PDF</button></td>
      </tr>`
    )
    .join('');

  tbody.querySelectorAll('[data-factura-pdf]').forEach((btn) => {
    btn.addEventListener('click', () =>
      descargarPdf(
        `/api/facturacion/facturas/${btn.dataset.facturaPdf}/pdf`,
        `factura-${btn.dataset.numero}.pdf`,
        btn
      )
    );
  });

  tbody.querySelectorAll('[data-factura-estado]').forEach((select) => {
    select.addEventListener('change', async (e) => {
      const res = await fetch(`/api/facturacion/facturas/${e.target.dataset.facturaEstado}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estado: e.target.value }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        mostrarResultadoFacturacion(data.error || 'No se pudo actualizar la factura', 'error');
      }
      cargarFacturas();
    });
  });
}

document.getElementById('btnRefrescarFacturas').addEventListener('click', () => cargarFacturas());

// ==================== LEADS (PROSPECCIÓN B2B) ====================

const ICONO_LEADS_VACIO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>';
const ESTADOS_LEADS = ['nuevo', 'contactado', 'interesado', 'cliente', 'descartado'];

async function cargarLeads() {
  const estado = document.getElementById('filtroEstadoLeads').value;
  const url = estado ? `/api/leads?estado=${encodeURIComponent(estado)}` : '/api/leads';
  const res = await fetch(url);
  const data = await res.json();
  renderLeads(data.leads);
}

function renderLeads(leads) {
  const tbody = document.getElementById('tablaLeads');
  tbody.innerHTML = '';
  document.getElementById('totalLeads').textContent = leads.length;

  if (leads.length === 0) {
    tbody.innerHTML = `
      <tr><td colspan="7">
        <div class="empty-state">
          ${ICONO_LEADS_VACIO}
          <div>Todavía no hay leads. Busca un rubro y una ciudad arriba.</div>
        </div>
      </td></tr>
    `;
    return;
  }

  leads.forEach((l) => {
    const tr = document.createElement('tr');
    const opciones = ESTADOS_LEADS.includes(l.estado)
      ? ESTADOS_LEADS
      : [l.estado, ...ESTADOS_LEADS]; // conserva un estado no estándar si ya lo tenía
    tr.innerHTML = `
      <td>${l.nombre}</td>
      <td>${l.rubro || '-'}</td>
      <td>${l.direccion || '-'}</td>
      <td>${l.telefono}</td>
      <td>${l.sitio_web ? `<a href="${l.sitio_web}" target="_blank" rel="noopener noreferrer">Sitio</a>` : '-'}</td>
      <td><a href="${l.link_whatsapp}" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-outline">WhatsApp</a></td>
      <td>
        <select data-id="${l.id}" class="estado-lead-select">
          ${opciones.map((op) => `<option value="${op}" ${op === l.estado ? 'selected' : ''}>${op}</option>`).join('')}
        </select>
      </td>
    `;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll('.estado-lead-select').forEach((sel) => {
    sel.addEventListener('change', async (e) => {
      const id = Number(e.target.dataset.id);
      await fetch(`/api/leads/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estado: e.target.value }),
      });
    });
  });
}

document.getElementById('filtroEstadoLeads').addEventListener('change', cargarLeads);

document.getElementById('formBuscarLeads').addEventListener('submit', async (e) => {
  e.preventDefault();
  const query = document.getElementById('leadsQuery').value.trim();
  const ciudad = document.getElementById('leadsCiudad').value.trim();
  const box = document.getElementById('leadsBusquedaResultado');
  const btn = e.target.querySelector('button[type="submit"]');

  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Buscando… esto puede tardar unos segundos.';
  btn.disabled = true;
  btn.classList.add('is-loading');

  try {
    const res = await fetch('/api/leads/buscar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, ciudad }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error al buscar');

    box.classList.add('ok');
    box.textContent = `Encontrados: ${data.total_encontrados} (proveedor: ${data.proveedor}). Nuevos: ${data.nuevos}, ya existían: ${data.duplicados}.`;
    cargarLeads();
  } catch (err) {
    box.classList.add('error');
    box.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
});

// ==================== WEBHOOK / CONVERSACIONES ====================

let conversacionActual = null; // teléfono de la conversación abierta en el chat
let pollMensajesActuales = null;

const ICONO_CONVERSACIONES_VACIO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" /></svg>';
const ICONOS_ESTADO_MSG = { enviado: '✓', entregado: '✓✓', leido: '✓✓', fallido: '✕' };

function inicialesDe(nombre, telefono) {
  return (nombre || telefono || '?').trim().slice(0, 2).toUpperCase();
}

/**
 * SQLite guarda `creado_en` como "YYYY-MM-DD HH:MM:SS" en UTC (lo que
 * da `datetime('now')`), sin indicador de zona horaria. `new Date()`
 * de JS interpreta ese formato como hora LOCAL si no le decimos lo
 * contrario, así que la fecha se ve corrida por el offset horario del
 * navegador. Convertirlo a formato ISO con "Z" antes de parsear le
 * aclara que es UTC, y `toLocaleString` ya lo muestra en tu hora local.
 */
function parseFechaUTC(fechaTexto) {
  if (!fechaTexto) return null;
  return new Date(fechaTexto.replace(' ', 'T') + 'Z');
}

function formatearHora(fechaTexto) {
  if (!fechaTexto) return '';
  return parseFechaUTC(fechaTexto).toLocaleString('es-CO', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str || '';
  return div.innerHTML;
}

async function cargarConversaciones() {
  const res = await fetch('/api/conversaciones');
  const data = await res.json();
  renderConversaciones(data.conversaciones);
  actualizarBadgeWebhook(data.conversaciones);
  if (guia.activa) {
    guia.conversaciones = data.conversaciones;
    actualizarGuia();
  }
}

function actualizarBadgeWebhook(conversaciones) {
  const total = conversaciones.reduce((acc, c) => acc + (c.no_leidos || 0), 0);
  const badge = document.getElementById('webhookBadgeTab');
  if (total > 0) {
    badge.textContent = total > 99 ? '99+' : total;
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

function renderConversaciones(conversaciones) {
  const cont = document.getElementById('listaConversaciones');
  document.getElementById('totalConversaciones').textContent = conversaciones.length;

  if (conversaciones.length === 0) {
    cont.innerHTML = esClienteAdmin
      ? `<div class="empty-state">${ICONO_CONVERSACIONES_VACIO}<div>Todavía no han llegado mensajes al webhook.</div></div>`
      : `<div class="empty-state">${ICONO_CONVERSACIONES_VACIO}
          <div>Todavía no te han respondido. Cuando alguien responda una de tus campañas, la conversación aparece aquí.</div>
          <button type="button" class="btn btn-sm btn-outline" data-ir-a="campana" style="margin-top: 12px;">Enviar una campaña</button>
        </div>`;
    return;
  }

  cont.innerHTML = '';
  conversaciones.forEach((c) => {
    const nombreMostrar = c.nombre || c.telefono;
    const prefijo = c.ultimo_direccion === 'saliente' ? 'Tú: ' : '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'conv-item' + (c.telefono === conversacionActual ? ' active' : '');
    btn.innerHTML = `
      <span class="conv-avatar">${inicialesDe(c.nombre, c.telefono)}</span>
      <span class="conv-body">
        <span class="conv-top">
          <span class="conv-nombre">${escapeHtml(nombreMostrar)}</span>
          <span class="conv-hora">${formatearHora(c.ultimo_en)}</span>
        </span>
        <span class="conv-preview"><span>${escapeHtml(prefijo + (c.ultimo_mensaje || '').slice(0, 40))}</span></span>
        ${esClienteAdmin && c.via ? `<span class="conv-via">vía ${escapeHtml(c.via)}</span>` : ''}
      </span>
      ${c.no_leidos > 0 ? `<span class="conv-unread-badge">${c.no_leidos}</span>` : ''}
    `;
    btn.addEventListener('click', () => abrirConversacion(c.telefono, c.nombre));
    cont.appendChild(btn);
  });
}

async function abrirConversacion(telefono, nombre) {
  conversacionActual = telefono;
  document.getElementById('chatVacio').classList.add('hidden');
  document.getElementById('chatActivo').classList.remove('hidden');
  document.getElementById('chatContactoNombre').textContent = nombre || telefono;
  document.getElementById('chatContactoTelefono').textContent = nombre ? telefono : '';

  await cargarMensajes(telefono);
  cargarConversaciones(); // refresca la lista para marcar esta conversación como activa y sacar su badge

  clearInterval(pollMensajesActuales);
  pollMensajesActuales = setInterval(() => cargarMensajes(telefono), 4000);
}

async function cargarMensajes(telefono) {
  const res = await fetch(`/api/conversaciones/${encodeURIComponent(telefono)}/mensajes`);
  const data = await res.json();
  if (conversacionActual !== telefono) return; // se cambió de conversación mientras esperaba la respuesta
  renderMensajes(data.mensajes);
}

const TIPOS_CON_MEDIA = new Set(['image', 'sticker', 'video', 'audio', 'document']);

/**
 * Placeholders tipo "[Imagen]" que guarda el servidor cuando el mensaje
 * no trae caption — no tiene sentido repetirlos como texto debajo de la
 * vista previa del archivo, así que se ocultan (el media ya lo dice).
 */
const PLACEHOLDERS_MEDIA = new Set(['[Imagen]', '[Sticker]', '[Video]', '[Audio]', '[Nota de voz]']);

function renderMediaMensaje(m) {
  if (!TIPOS_CON_MEDIA.has(m.tipo) || !m.media_id) return '';
  const url = `/api/mensajes/${m.id}/media`;

  if (m.tipo === 'image' || m.tipo === 'sticker') {
    return `<img src="${url}" alt="" class="msg-media-img" loading="lazy" />`;
  }
  if (m.tipo === 'video') {
    return `<video src="${url}" controls preload="metadata" class="msg-media-video"></video>`;
  }
  if (m.tipo === 'audio') {
    return `<audio src="${url}" controls preload="metadata" class="msg-media-audio"></audio>`;
  }
  if (m.tipo === 'document') {
    const nombre = (m.texto || '').replace(/^\[Documento\]\s*/, '') || 'Descargar documento';
    return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="msg-media-doc">📄 ${escapeHtml(nombre)}</a>`;
  }
  return '';
}

function renderMensajes(mensajes) {
  const cont = document.getElementById('chatMensajes');
  const estabaAbajo = cont.scrollTop + cont.clientHeight >= cont.scrollHeight - 40;
  cont.innerHTML = '';

  if (mensajes.length === 0) {
    cont.innerHTML = `<div class="empty-state">Todavía no hay mensajes en esta conversación.</div>`;
    return;
  }

  mensajes.forEach((m) => {
    const div = document.createElement('div');
    div.className = `msg-burbuja ${m.direccion === 'saliente' ? 'msg-saliente' : 'msg-entrante'}`;
    const tick = m.direccion === 'saliente' ? (ICONOS_ESTADO_MSG[m.estado] || '') : '';
    const media = renderMediaMensaje(m);
    const mostrarTexto = m.texto && !(media && PLACEHOLDERS_MEDIA.has(m.texto));
    div.innerHTML = `
      ${media}
      ${mostrarTexto ? `<div>${escapeHtml(m.texto)}</div>` : ''}
      <div class="msg-meta${m.estado === 'fallido' ? ' error' : ''}">
        <span class="msg-hora">${formatearHora(m.creado_en)}</span>
        ${tick ? `<span>${tick}</span>` : ''}
      </div>
    `;
    if (m.estado === 'fallido' && m.error) div.title = m.error;
    cont.appendChild(div);
  });

  if (estabaAbajo) cont.scrollTop = cont.scrollHeight;
}

document.getElementById('formResponder').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!conversacionActual) return;
  const input = document.getElementById('inputRespuesta');
  const texto = input.value.trim();
  if (!texto) return;

  const btn = e.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const res = await fetch(`/api/conversaciones/${encodeURIComponent(conversacionActual)}/responder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texto }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo enviar la respuesta');
    input.value = '';
    await cargarMensajes(conversacionActual);
    cargarConversaciones();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('btnRefrescarConversaciones').addEventListener('click', () => cargarConversaciones());

// ==================== PLANTILLAS (solicitudes) ====================
//
// Cualquier cliente arma acá su plantilla con el mismo formato que pide el
// creador de plantillas de Meta y la manda como "solicitud" (POST
// /api/plantillas). El admin ve todas las de todos los clientes en la
// pestaña "Solicitudes" (GET /api/admin/plantillas) y les va cambiando el
// estado y asignando un número (PATCH /api/admin/plantillas/:id).

let botonesPlantilla = []; // [{ tipo: 'QUICK_REPLY'|'URL'|'PHONE_NUMBER', texto, url, telefono }]
let numerosAdminCache = []; // números del admin, para el selector de "Solicitudes"

/** Arma el botón "Escribirnos por WhatsApp" de la tarjeta de número personalizado. */
function configurarBotonNumeroPersonalizado() {
  document.getElementById('linkNumeroPersonalizado').href = linkWhatsapp(
    'Hola, quiero un número de WhatsApp personalizado (línea exclusiva con perfil de WhatsApp Business propio) para mi negocio. ¿Cómo es el proceso y cuánto cuesta?',
  );
}

/**
 * Botón flotante de soporte: el mensaje dice en qué pestaña está el cliente
 * cuando hace clic (se arma en ese momento, no al cargar).
 */
function prepararBotonSoporte() {
  const btn = document.getElementById('btnSoporteWhatsapp');
  if (!btn) return;
  const actualizar = () => {
    const tab = document.querySelector('.tab-btn.active');
    const seccion = tab?.textContent.trim().replace(/\s+\d+$/, '').trim();
    btn.href = linkWhatsapp(seccion
      ? `Hola, necesito ayuda con la sección "${seccion}" de Daemon Leads.`
      : 'Hola, necesito ayuda con Daemon Leads.');
  };
  actualizar();
  // pointerdown/focus: el href ya está actualizado antes de que el navegador siga el link.
  btn.addEventListener('pointerdown', actualizar);
  btn.addEventListener('focus', actualizar);
  btn.addEventListener('click', actualizar);
}
prepararBotonSoporte();

const ETIQUETAS_ESTADO_PLANTILLA = {
  pendiente: 'Pendiente',
  esperando_confirmacion: 'Esperando confirmación',
  lista_para_enviar: 'Lista para enviar',
  rechazada: 'Rechazada',
  cancelada: 'Cancelada',
};

const ETIQUETAS_CATEGORIA_PLANTILLA = { MARKETING: 'Marketing', UTILITY: 'Utilidad', AUTHENTICATION: 'Autenticación' };

// Qué significa cada estado y qué puede hacer el cliente, en palabras simples.
const QUE_SIGUE_PLANTILLA = {
  pendiente: 'Aún no empezamos a revisarla. Puedes cancelarla o duplicarla para cambiarla.',
  esperando_confirmacion: 'Ya la enviamos a Meta. Suele tardar de unos minutos a un día.',
  lista_para_enviar: 'Aprobada. Elígela por su nombre en «Nueva campaña».',
  rechazada: 'Meta no la aprobó. Abre el detalle para ver por qué y duplícala para corregirla.',
  cancelada: 'Cancelada: no se enviará a Meta.',
};

// Mismos límites que valida el servidor (plantillas.js) y que exige Meta.
const LIMITES_BOTONES_PLANTILLA = { QUICK_REPLY: 3, URL: 2, PHONE_NUMBER: 1 };
const ETIQUETAS_BOTON_PLANTILLA = {
  QUICK_REPLY: 'Respuesta rápida (el cliente toca y responde)',
  URL: 'Enlace a un sitio web',
  PHONE_NUMBER: 'Llamar a un teléfono',
};
const MAX_BODY_PLANTILLA = 1024;
const MAX_MUESTRA_BYTES = { IMAGE: 5 * 1024 * 1024, VIDEO: 16 * 1024 * 1024 };
const SUGERENCIAS_EJEMPLO = ['Un nombre (ej: Ana)', 'Una fecha (ej: 25 de octubre)', 'Una hora (ej: 3:00 p. m.)', 'Otro dato (ej: 10458)'];

const AYUDA_ENCABEZADO_PLANTILLA = {
  NONE: 'Un encabezado ayuda a llamar la atención, pero no es obligatorio.',
  TEXT: 'Una línea corta en negrita arriba del mensaje. Máx. 60 caracteres y sin variables.',
  IMAGE: 'Sube una imagen de muestra .jpg o .png (máx. 5 MB). Meta la usa para aprobar la plantilla; en cada campaña podrás enviar otra.',
  VIDEO: 'Sube un video de muestra .mp4 o .3gp (máx. 16 MB). En cada campaña podrás enviar otro.',
  DOCUMENT: 'Sube un PDF de muestra. En cada campaña podrás enviar otro.',
};

/** Modelos para empezar: rellenan todo el formulario (incluidos los ejemplos de las variables). */
const MODELOS_PLANTILLA = [
  {
    id: 'cita', titulo: 'Recordatorio de cita', descripcion: 'Avisa a tus clientes de su cita',
    categoria: 'UTILITY', nombre: 'recordatorio_cita', idioma: 'es', header_tipo: 'NONE', header_texto: '',
    body: 'Hola {{1}}, te recordamos tu cita del {{2}} a las {{3}}. Si no puedes asistir, avísanos para reprogramarla.',
    footer: 'Gracias por confiar en nosotros', ejemplos: ['Ana', '25 de octubre', '3:00 p. m.'],
    botones: [{ tipo: 'QUICK_REPLY', texto: 'Confirmar asistencia' }, { tipo: 'QUICK_REPLY', texto: 'Reprogramar' }],
  },
  {
    id: 'pedido', titulo: 'Confirmación de pedido', descripcion: 'Confirma una compra o un pago',
    categoria: 'UTILITY', nombre: 'confirmacion_pedido', idioma: 'es', header_tipo: 'NONE', header_texto: '',
    body: 'Hola {{1}}, recibimos tu pedido n.º {{2}}. Te avisaremos cuando salga hacia tu dirección. ¡Gracias por tu compra!',
    footer: '', ejemplos: ['Carlos', '10458'],
    botones: [{ tipo: 'URL', texto: 'Ver mi pedido', url: 'https://tutienda.com/pedidos' }],
  },
  {
    id: 'promo', titulo: 'Promoción', descripcion: 'Una oferta con enlace',
    categoria: 'MARKETING', nombre: 'promo_semana', idioma: 'es', header_tipo: 'TEXT', header_texto: 'Oferta de la semana',
    body: '¡Hola {{1}}! Esta semana tienes {{2}} de descuento en toda la tienda. Aprovéchalo hasta el domingo.',
    footer: 'Responde NO para dejar de recibir ofertas', ejemplos: ['Laura', '20%'],
    botones: [{ tipo: 'URL', texto: 'Ver ofertas', url: 'https://tutienda.com/ofertas' }, { tipo: 'QUICK_REPLY', texto: 'No recibir más' }],
  },
  {
    id: 'bienvenida', titulo: 'Bienvenida', descripcion: 'Saluda a un cliente nuevo',
    categoria: 'MARKETING', nombre: 'bienvenida_cliente', idioma: 'es', header_tipo: 'NONE', header_texto: '',
    body: 'Hola {{1}}, ¡bienvenido! Estamos para ayudarte con lo que necesites. Escríbenos cuando quieras.',
    footer: '', ejemplos: ['Marta'],
    botones: [{ tipo: 'QUICK_REPLY', texto: 'Hablar con un asesor' }],
  },
];

let ejemplosPlantilla = []; // un ejemplo por variable {{N}} del cuerpo
let urlMuestraPlantilla = null; // object URL de la muestra elegida (para la vista previa)
let cuerpoPlantillaTocado = false; // los errores del cuerpo se muestran tras salir del campo, no mientras se escribe
let solicitudesPlantillaCache = [];

const $pl = (id) => document.getElementById(id);

/** "Mi Promo 2026" → "mi_promo_2026" (el formato que pide Meta). */
function normalizarNombrePlantilla(texto) {
  return String(texto || '')
    .trim().toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

/** Números de variable distintos y ordenados que aparecen en un texto. */
function variablesDistintas(texto) {
  const nums = new Set();
  String(texto || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => { nums.add(Number(n)); return ''; });
  return Array.from(nums).sort((a, b) => a - b);
}

/** Reglas de Meta sobre el cuerpo (las mismas que valida el servidor). Devuelve { errores, avisos, cantidad }. */
function analizarCuerpoPlantilla(cuerpo) {
  const errores = [];
  const avisos = [];
  const nums = variablesDistintas(cuerpo);
  for (let i = 0; i < nums.length; i += 1) {
    if (nums[i] !== i + 1) {
      errores.push(`Las variables van en orden y sin saltos ({{1}}, {{2}}, {{3}}…). Falta {{${i + 1}}} antes de {{${nums[i]}}}.`);
      break;
    }
  }
  if (nums.length > 0) {
    if (/^\s*\{\{\s*\d+\s*\}\}/.test(cuerpo)) errores.push('El mensaje no puede empezar con una variable. Escribe antes un saludo o una palabra (ej: «Hola {{1}}»).');
    if (/\{\{\s*\d+\s*\}\}\s*$/.test(cuerpo)) errores.push('El mensaje no puede terminar con una variable. Agrega después un punto o una frase.');
    if (/\}\}\{\{/.test(cuerpo)) errores.push('Dos variables no pueden ir pegadas ({{1}}{{2}}). Sepáralas con texto o un espacio.');
    const palabras = cuerpo.replace(/\{\{\s*\d+\s*\}\}/g, ' ').split(/\s+/).filter(Boolean).length;
    if (palabras < nums.length * 3) avisos.push('Tienes muchas variables para tan poco texto: Meta suele rechazar eso. Agrega más texto fijo alrededor.');
  }
  return { errores, avisos, cantidad: nums.length };
}

function categoriaPlantillaElegida() {
  return document.querySelector('input[name="categoriaPlantilla"]:checked')?.value || '';
}

/** Lee todo el formulario en un solo objeto (la vista previa, la revisión y el envío usan este mismo). */
function leerFormularioPlantilla() {
  const body = $pl('inputPlantillaBody').value;
  const cantidad = analizarCuerpoPlantilla(body).cantidad;
  return {
    categoria: categoriaPlantillaElegida(),
    nombreEscrito: $pl('inputPlantillaNombre').value,
    nombre: normalizarNombrePlantilla($pl('inputPlantillaNombre').value),
    idioma: $pl('selectPlantillaIdioma').value,
    headerTipo: $pl('selectPlantillaHeaderTipo').value,
    headerTexto: $pl('inputPlantillaHeaderTexto').value.trim(),
    muestra: $pl('inputPlantillaMuestra').files[0] || null,
    body: body.trim(),
    footer: $pl('inputPlantillaFooter').value.trim(),
    ejemplos: Array.from({ length: cantidad }, (_, i) => String(ejemplosPlantilla[i] ?? '').trim()),
    botones: botonesPlantilla.map((b) => ({ ...b })),
    nota: $pl('inputPlantillaNota').value.trim(),
  };
}

/** Problemas de un botón concreto, en palabras claras (o '' si está bien). */
function errorDeBoton(b) {
  if (!String(b.texto || '').trim()) return 'Escribe el texto del botón (lo que verá tu cliente).';
  if (b.tipo === 'URL' && !/^https?:\/\/\S+\.\S+$/i.test(String(b.url || '').trim())) return 'El enlace debe empezar por https:// (ej: https://tutienda.com).';
  if (b.tipo === 'PHONE_NUMBER' && !/^\d{8,15}$/.test(String(b.telefono || '').trim().replace(/^\+/, ''))) return 'El teléfono lleva código de país y solo números (ej: 573001234567).';
  return '';
}

/** Error de la muestra del encabezado (tipo de archivo o peso) o ''. */
function errorMuestraPlantilla(f) {
  if (!f.muestra) return '';
  const nombre = f.muestra.name.toLowerCase();
  const permitidos = { IMAGE: /\.(jpe?g|png)$/, VIDEO: /\.(mp4|3gpp?)$/, DOCUMENT: /\.pdf$/ }[f.headerTipo];
  if (permitidos && !permitidos.test(nombre)) return 'Ese archivo no corresponde al tipo de encabezado elegido.';
  const max = MAX_MUESTRA_BYTES[f.headerTipo];
  if (max && f.muestra.size > max) return `El archivo pesa ${(f.muestra.size / 1048576).toFixed(1)} MB y el máximo es ${max / 1048576} MB.`;
  return '';
}

/**
 * Lista de revisión: qué está bien (ok), qué conviene mirar (aviso) y qué
 * impide enviar (error). `campo` es el selector al que lleva el botón "Ir".
 */
function calcularChecklistPlantilla(f) {
  const items = [];
  const analisis = analizarCuerpoPlantilla(f.body);

  items.push(f.categoria
    ? { nivel: 'ok', texto: `Tipo: ${ETIQUETAS_CATEGORIA_PLANTILLA[f.categoria]}` }
    : { nivel: 'error', texto: 'Elige el tipo de plantilla (paso 2)', campo: '#categoriasPlantilla input' });

  if (!f.nombre) items.push({ nivel: 'error', texto: 'Ponle un nombre (paso 3)', campo: '#inputPlantillaNombre' });
  else items.push({ nivel: 'ok', texto: `Nombre: ${f.nombre}` });

  if (!f.body) items.push({ nivel: 'error', texto: 'Escribe el mensaje (paso 4)', campo: '#inputPlantillaBody' });
  else if (analisis.errores.length > 0) items.push({ nivel: 'error', texto: analisis.errores[0], campo: '#inputPlantillaBody' });
  else items.push({ nivel: 'ok', texto: `Mensaje escrito (${f.body.length} de ${MAX_BODY_PLANTILLA} caracteres)` });

  if (f.body && analisis.errores.length === 0 && analisis.cantidad > 0) {
    const faltan = f.ejemplos.map((e, i) => (e ? 0 : i + 1)).filter(Boolean);
    items.push(faltan.length > 0
      ? { nivel: 'error', texto: `Falta el ejemplo de ${faltan.map((n) => `{{${n}}}`).join(', ')} (paso 5)`, campo: `#ejemplosVariables [data-ejemplo="${faltan[0] - 1}"]` }
      : { nivel: 'ok', texto: `${analisis.cantidad} ${analisis.cantidad === 1 ? 'variable con ejemplo' : 'variables con ejemplo'}` });
  }

  if (f.headerTipo === 'TEXT') {
    if (!f.headerTexto) items.push({ nivel: 'error', texto: 'Escribe el texto del encabezado o quítalo', campo: '#inputPlantillaHeaderTexto' });
    else if (/\{\{/.test(f.headerTexto)) items.push({ nivel: 'error', texto: 'El encabezado no puede llevar variables', campo: '#inputPlantillaHeaderTexto' });
    else items.push({ nivel: 'ok', texto: 'Encabezado de texto listo' });
  } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(f.headerTipo)) {
    const errMuestra = errorMuestraPlantilla(f);
    if (!f.muestra) items.push({ nivel: 'error', texto: 'Sube el archivo de muestra del encabezado', campo: '#inputPlantillaMuestra' });
    else if (errMuestra) items.push({ nivel: 'error', texto: errMuestra, campo: '#inputPlantillaMuestra' });
    else items.push({ nivel: 'ok', texto: 'Archivo de muestra listo' });
  }

  if (/\{\{/.test(f.footer)) items.push({ nivel: 'error', texto: 'El pie no puede llevar variables', campo: '#inputPlantillaFooter' });

  const botonMal = f.botones.findIndex((b) => errorDeBoton(b));
  if (botonMal >= 0) items.push({ nivel: 'error', texto: `Botón ${botonMal + 1}: ${errorDeBoton(f.botones[botonMal])}`, campo: `#listaBotonesPlantilla [data-fila-boton="${botonMal}"] input` });
  else if (f.botones.length > 0) items.push({ nivel: 'ok', texto: `${f.botones.length} ${f.botones.length === 1 ? 'botón completo' : 'botones completos'}` });

  // Avisos: no bloquean, pero evitan rechazos comunes.
  analisis.avisos.forEach((a) => items.push({ nivel: 'aviso', texto: a, campo: '#inputPlantillaBody' }));
  if (f.categoria === 'AUTHENTICATION') {
    items.push({ nivel: 'aviso', texto: 'Autenticación es solo para códigos de verificación. Meta suele exigir su formato fijo; si tu mensaje no es un código, elige Utilidad.', campo: '#categoriasPlantilla input' });
  }
  if (f.categoria === 'MARKETING' && !f.botones.some((b) => b.tipo === 'QUICK_REPLY') && !f.footer) {
    items.push({ nivel: 'aviso', texto: 'En Marketing conviene dar una forma de dejar de recibir mensajes (un botón «No recibir más» o un pie que lo explique). Evita reportes de spam.', campo: '#listaBotonesPlantilla' });
  }
  return items;
}

const ICONO_CHECK_PL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10" /></svg>';
const ICONO_ALERTA_PL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8v5M12 17h.01" /><circle cx="12" cy="12" r="9" /></svg>';
const ICONO_X_PL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>';
const ICONOS_BOTON_WA = {
  QUICK_REPLY: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5" /><path d="M20 20v-7a4 4 0 0 0-4-4H4" /></svg>',
  URL: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>',
  PHONE_NUMBER: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.2a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2Z" /></svg>',
};

/** Burbuja de WhatsApp con encabezado, cuerpo, pie y botones. La usan el formulario y el detalle de una solicitud. */
function htmlVistaPreviaPlantilla({ headerTipo, headerTexto, headerUrl, body, footer, ejemplos, botones }) {
  let header = '';
  if (headerTipo === 'TEXT' && headerTexto) {
    header = `<div class="wa-header-texto">${escapeHtml(headerTexto)}</div>`;
  } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(headerTipo)) {
    const etiqueta = { IMAGE: 'Imagen', VIDEO: 'Video', DOCUMENT: 'Documento' }[headerTipo];
    if (headerUrl && headerTipo === 'IMAGE') header = `<img class="wa-header-media" src="${escapeHtml(headerUrl)}" alt="Imagen del encabezado" />`;
    else if (headerUrl && headerTipo === 'VIDEO') header = `<video class="wa-header-media" src="${escapeHtml(headerUrl)}" muted preload="metadata"></video>`;
    else header = `<div class="wa-header-vacio">${etiqueta} del encabezado</div>`;
  }

  const cuerpoHtml = body
    ? htmlCuerpoPlantilla(body, ejemplos).replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    : '<span class="wa-vacio">Aquí aparecerá tu mensaje…</span>';
  const pie = footer ? `<div class="wa-pie">${escapeHtml(footer)}</div>` : '';
  const hora = new Date().toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' });
  const botonesHtml = (botones || []).map((b) => `
    <div class="wa-boton">${ICONOS_BOTON_WA[b.tipo] || ''}<span>${b.texto ? escapeHtml(b.texto) : 'Texto del botón'}</span></div>`).join('');

  return `
    <div class="wa-chat">
      <div class="wa-burbuja">
        ${header}
        <div class="wa-cuerpo">${cuerpoHtml}</div>
        ${pie}
        <div class="wa-hora">${hora}</div>
      </div>
      ${botonesHtml ? `<div class="wa-botones">${botonesHtml}</div>` : ''}
    </div>`;
}

// ---------- Botones ----------

function conteoBotonesPlantilla(excluirIdx = -1) {
  const conteo = { QUICK_REPLY: 0, URL: 0, PHONE_NUMBER: 0 };
  botonesPlantilla.forEach((b, i) => { if (i !== excluirIdx) conteo[b.tipo] += 1; });
  return conteo;
}

function renderBotonesPlantilla() {
  const cont = $pl('listaBotonesPlantilla');
  cont.innerHTML = '';
  botonesPlantilla.forEach((b, idx) => {
    const otros = conteoBotonesPlantilla(idx);
    const opcion = (tipo) => {
      const lleno = otros[tipo] >= LIMITES_BOTONES_PLANTILLA[tipo];
      return `<option value="${tipo}" ${b.tipo === tipo ? 'selected' : ''} ${lleno ? 'disabled' : ''}>${ETIQUETAS_BOTON_PLANTILLA[tipo]}${lleno ? ' — límite alcanzado' : ''}</option>`;
    };
    const fila = document.createElement('div');
    fila.className = 'param-fila';
    fila.dataset.filaBoton = idx;
    fila.innerHTML = `
      <div class="param-row">
        <span class="param-index" aria-hidden="true">${idx + 1}</span>
        <select data-idx="${idx}" class="boton-tipo" aria-label="Tipo del botón ${idx + 1}">${opcion('QUICK_REPLY')}${opcion('URL')}${opcion('PHONE_NUMBER')}</select>
        <input type="text" data-idx="${idx}" class="boton-texto" placeholder="Texto del botón (máx. 25)" value="${escapeHtml(b.texto || '')}" maxlength="25" aria-label="Texto del botón ${idx + 1}" />
        <input type="text" data-idx="${idx}" class="boton-url ${b.tipo === 'URL' ? '' : 'hidden'}" placeholder="https://tusitio.com" value="${escapeHtml(b.url || '')}" aria-label="Enlace del botón ${idx + 1}" />
        <input type="text" data-idx="${idx}" class="boton-telefono ${b.tipo === 'PHONE_NUMBER' ? '' : 'hidden'}" inputmode="tel" placeholder="573001234567" value="${escapeHtml(b.telefono || '')}" aria-label="Teléfono del botón ${idx + 1}" />
        <button type="button" class="btn-danger-sm" data-remove="${idx}" title="Quitar" aria-label="Quitar botón ${idx + 1}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
      </div>
      <div class="param-ayuda" data-ayuda-boton="${idx}" role="status"></div>`;
    cont.appendChild(fila);
  });

  cont.querySelectorAll('.boton-tipo').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      botonesPlantilla[Number(e.target.dataset.idx)].tipo = e.target.value;
      renderBotonesPlantilla();
      actualizarFormularioPlantilla();
    });
  });
  const enlazar = (clase, campo) => cont.querySelectorAll(clase).forEach((inp) => {
    inp.addEventListener('input', (e) => {
      botonesPlantilla[Number(e.target.dataset.idx)][campo] = e.target.value;
      actualizarFormularioPlantilla();
    });
    inp.addEventListener('blur', (e) => {
      const idx = Number(e.target.dataset.idx);
      const ayuda = cont.querySelector(`[data-ayuda-boton="${idx}"]`);
      const err = errorDeBoton(botonesPlantilla[idx]);
      ayuda.textContent = err;
      ayuda.className = `param-ayuda${err ? ' param-ayuda-error' : ''}`;
    });
  });
  enlazar('.boton-texto', 'texto');
  enlazar('.boton-url', 'url');
  enlazar('.boton-telefono', 'telefono');
  cont.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      botonesPlantilla.splice(Number(btn.dataset.remove), 1);
      renderBotonesPlantilla();
      actualizarFormularioPlantilla();
    });
  });

  // Resumen de límites y botón "Agregar" deshabilitado cuando no cabe otro.
  const c = conteoBotonesPlantilla();
  $pl('resumenLimitesBotones').textContent =
    `Llevas ${c.QUICK_REPLY} de 3 respuestas rápidas, ${c.URL} de 2 enlaces y ${c.PHONE_NUMBER} de 1 llamada.`;
  const hayCupo = botonesPlantilla.length < 10 && Object.keys(LIMITES_BOTONES_PLANTILLA).some((t) => c[t] < LIMITES_BOTONES_PLANTILLA[t]);
  const btnAgregar = $pl('btnAgregarBotonPlantilla');
  btnAgregar.disabled = !hayCupo;
  btnAgregar.title = hayCupo ? '' : 'Ya alcanzaste el máximo de botones permitido por Meta';
}

$pl('btnAgregarBotonPlantilla').addEventListener('click', () => {
  const c = conteoBotonesPlantilla();
  const tipo = Object.keys(LIMITES_BOTONES_PLANTILLA).find((t) => c[t] < LIMITES_BOTONES_PLANTILLA[t]);
  if (!tipo) return;
  botonesPlantilla.push({ tipo, texto: '', url: '', telefono: '' });
  renderBotonesPlantilla();
  actualizarFormularioPlantilla();
  $pl('listaBotonesPlantilla').querySelector(`[data-fila-boton="${botonesPlantilla.length - 1}"] .boton-texto`)?.focus();
});

// ---------- Ejemplos de variables ----------

/** Mantiene una fila de ejemplo por cada variable del cuerpo, sin perder lo ya escrito ni el foco. */
function sincronizarEjemplosPlantilla(cantidad) {
  const cont = $pl('ejemplosVariables');
  const filas = cont.querySelectorAll('[data-fila-ejemplo]').length;
  $pl('ejemplosVacio').classList.toggle('hidden', cantidad > 0);
  $pl('ejemplosNota').classList.toggle('hidden', cantidad === 0);
  if (filas === cantidad) return;

  cont.innerHTML = '';
  for (let i = 0; i < cantidad; i += 1) {
    const fila = document.createElement('div');
    fila.className = 'param-fila';
    fila.dataset.filaEjemplo = i;
    fila.innerHTML = `
      <div class="param-row">
        <span class="param-index" aria-hidden="true">{{${i + 1}}}</span>
        <input type="text" data-ejemplo="${i}" maxlength="100" autocomplete="off"
          placeholder="${escapeHtml(SUGERENCIAS_EJEMPLO[i] || 'Un ejemplo real de este dato')}"
          aria-label="Ejemplo de la variable {{${i + 1}}}" value="${escapeHtml(ejemplosPlantilla[i] || '')}" />
      </div>
      <div class="param-ayuda" data-ayuda-ejemplo="${i}" role="status"></div>`;
    cont.appendChild(fila);
  }
  cont.querySelectorAll('[data-ejemplo]').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      ejemplosPlantilla[Number(e.target.dataset.ejemplo)] = e.target.value;
      actualizarFormularioPlantilla();
    });
    inp.addEventListener('blur', (e) => {
      const i = Number(e.target.dataset.ejemplo);
      const ayuda = cont.querySelector(`[data-ayuda-ejemplo="${i}"]`);
      const vacio = !e.target.value.trim();
      ayuda.textContent = vacio ? `Escribe un ejemplo real para {{${i + 1}}}: Meta lo pide para aprobarla.` : '';
      ayuda.className = `param-ayuda${vacio ? ' param-ayuda-error' : ''}`;
    });
  });
}

// ---------- Actualización en vivo (nombre, contadores, ejemplos, vista previa y revisión) ----------

function pintarContador(el, actual, max, sufijo = '') {
  el.textContent = `${actual} / ${max}${sufijo}`;
  el.classList.toggle('error-text', actual > max * 0.9);
}

function actualizarFormularioPlantilla() {
  const f = leerFormularioPlantilla();
  const analisis = analizarCuerpoPlantilla($pl('inputPlantillaBody').value);

  // Nombre: se explica qué cambió en vez de borrar caracteres en silencio.
  const ayudaNombre = $pl('ayudaPlantillaNombre');
  const escrito = f.nombreEscrito.trim();
  if (!escrito) {
    ayudaNombre.textContent = 'Escríbelo como quieras: lo convertimos al formato que pide Meta (minúsculas, sin tildes ni espacios).';
    ayudaNombre.className = 'param-ayuda';
  } else if (!f.nombre) {
    ayudaNombre.textContent = 'Usa al menos una letra o un número.';
    ayudaNombre.className = 'param-ayuda param-ayuda-error';
  } else if (f.nombre !== escrito) {
    ayudaNombre.textContent = `Se enviará como: ${f.nombre} (en minúsculas, sin tildes, y con guion bajo en lugar de espacios).`;
    ayudaNombre.className = 'param-ayuda param-ayuda-warn';
  } else {
    ayudaNombre.textContent = `Nombre listo: ${f.nombre}`;
    ayudaNombre.className = 'param-ayuda param-ayuda-ok';
  }

  // Encabezado, pie y cuerpo.
  pintarContador($pl('contadorPlantillaHeader'), f.headerTexto.length, 60, ' · sin variables');
  pintarContador($pl('contadorPlantillaFooter'), f.footer.length, 60, ' · sin variables ni enlaces');
  pintarContador($pl('contadorPlantillaBody'), $pl('inputPlantillaBody').value.length, MAX_BODY_PLANTILLA);

  const ayudaCuerpo = $pl('ayudaPlantillaBody');
  if (cuerpoPlantillaTocado && analisis.errores.length > 0) {
    ayudaCuerpo.textContent = analisis.errores[0];
    ayudaCuerpo.className = 'param-ayuda param-ayuda-error';
  } else if (analisis.cantidad > 0 && analisis.errores.length === 0) {
    ayudaCuerpo.textContent = `Variables detectadas: ${variablesDistintas($pl('inputPlantillaBody').value).map((n) => `{{${n}}}`).join(', ')}. Escribe un ejemplo de cada una en el paso 5.`;
    ayudaCuerpo.className = 'param-ayuda param-ayuda-ok';
  } else {
    ayudaCuerpo.textContent = '';
    ayudaCuerpo.className = 'param-ayuda';
  }

  // Muestra del encabezado.
  const ayudaMuestra = $pl('ayudaPlantillaMuestra');
  const errMuestra = errorMuestraPlantilla(f);
  ayudaMuestra.textContent = errMuestra || AYUDA_ENCABEZADO_PLANTILLA[f.headerTipo] || '';
  ayudaMuestra.className = `param-ayuda${errMuestra ? ' param-ayuda-error' : ''}`;

  sincronizarEjemplosPlantilla(analisis.errores.length === 0 ? analisis.cantidad : Math.max(analisis.cantidad, 0));
  const f2 = leerFormularioPlantilla(); // ya con la cantidad de ejemplos al día

  $pl('waPreview').innerHTML = htmlVistaPreviaPlantilla({
    headerTipo: f2.headerTipo,
    headerTexto: f2.headerTexto,
    headerUrl: urlMuestraPlantilla,
    body: $pl('inputPlantillaBody').value.trim(),
    footer: f2.footer,
    ejemplos: f2.ejemplos,
    botones: f2.botones,
  });

  // Revisión.
  const items = calcularChecklistPlantilla(f2);
  const hayError = items.some((i) => i.nivel === 'error');
  const icono = { ok: ICONO_CHECK_PL, aviso: ICONO_ALERTA_PL, error: ICONO_X_PL };
  const nombreNivel = { ok: 'Listo', aviso: 'Aviso', error: 'Falta' };
  $pl('checklistPlantilla').innerHTML = items.map((i) => `
    <li class="checklist-item checklist-${i.nivel}">
      <span class="checklist-icono">${icono[i.nivel]}</span>
      <span class="checklist-texto"><span class="sr-only">${nombreNivel[i.nivel]}: </span>${escapeHtml(i.texto)}</span>
      ${i.nivel !== 'ok' && i.campo ? `<button type="button" class="checklist-ir" data-campo="${escapeHtml(i.campo)}">Ir</button>` : ''}
    </li>`).join('');
  $pl('checklistPlantilla').querySelectorAll('.checklist-ir').forEach((btn) => {
    btn.addEventListener('click', () => {
      const campo = document.querySelector(btn.dataset.campo);
      if (campo) {
        campo.scrollIntoView({ block: 'center', behavior: 'smooth' });
        campo.focus({ preventScroll: true });
      }
    });
  });

  const btn = $pl('btnEnviarSolicitudPlantilla');
  btn.disabled = hayError;
  const primerError = items.find((i) => i.nivel === 'error');
  $pl('motivoBloqueoPlantilla').textContent = hayError ? `Para enviar: ${primerError.texto.charAt(0).toLowerCase()}${primerError.texto.slice(1).replace(/[.\s]+$/, '')}.` : 'Todo listo. Revisa la vista previa y envía tu solicitud.';
}

// ---------- Eventos del formulario ----------

$pl('formSolicitudPlantilla').addEventListener('input', actualizarFormularioPlantilla);
$pl('formSolicitudPlantilla').addEventListener('change', actualizarFormularioPlantilla);
$pl('inputPlantillaBody').addEventListener('blur', () => { cuerpoPlantillaTocado = true; actualizarFormularioPlantilla(); });

$pl('selectPlantillaHeaderTipo').addEventListener('change', (e) => {
  const tipo = e.target.value;
  $pl('campoPlantillaHeaderTexto').classList.toggle('hidden', tipo !== 'TEXT');
  $pl('campoPlantillaHeaderMuestra').classList.toggle('hidden', !['IMAGE', 'VIDEO', 'DOCUMENT'].includes(tipo));
  $pl('ayudaPlantillaHeader').textContent = AYUDA_ENCABEZADO_PLANTILLA[tipo];
});

$pl('inputPlantillaMuestra').addEventListener('change', (e) => {
  const archivo = e.target.files[0];
  $pl('inputPlantillaMuestraNombre').textContent = archivo?.name || 'Ningún archivo seleccionado';
  if (urlMuestraPlantilla) URL.revokeObjectURL(urlMuestraPlantilla);
  urlMuestraPlantilla = archivo && /^(image|video)\//.test(archivo.type) ? URL.createObjectURL(archivo) : null;
});

$pl('btnInsertarVariable').addEventListener('click', () => {
  const ta = $pl('inputPlantillaBody');
  const siguiente = variablesDistintas(ta.value).length + 1;
  const texto = `{{${siguiente}}}`;
  const ini = ta.selectionStart ?? ta.value.length;
  const fin = ta.selectionEnd ?? ta.value.length;
  ta.value = `${ta.value.slice(0, ini)}${texto}${ta.value.slice(fin)}`;
  ta.focus();
  ta.setSelectionRange(ini + texto.length, ini + texto.length);
  actualizarFormularioPlantilla();
});

// ---------- Modelos, duplicar y reinicio ----------

function resetearFormularioPlantilla() {
  $pl('formSolicitudPlantilla').reset();
  botonesPlantilla = [];
  ejemplosPlantilla = [];
  cuerpoPlantillaTocado = false;
  if (urlMuestraPlantilla) URL.revokeObjectURL(urlMuestraPlantilla);
  urlMuestraPlantilla = null;
  $pl('campoPlantillaHeaderTexto').classList.add('hidden');
  $pl('campoPlantillaHeaderMuestra').classList.add('hidden');
  $pl('ayudaPlantillaHeader').textContent = AYUDA_ENCABEZADO_PLANTILLA.NONE;
  $pl('inputPlantillaMuestraNombre').textContent = 'Ningún archivo seleccionado';
  $pl('ejemplosVariables').innerHTML = '';
  renderBotonesPlantilla();
  actualizarFormularioPlantilla();
}

/** Rellena el formulario con un modelo o con una solicitud anterior (duplicar). */
function cargarEnFormularioPlantilla(d) {
  resetearFormularioPlantilla();
  const radio = document.querySelector(`input[name="categoriaPlantilla"][value="${d.categoria}"]`);
  if (radio) radio.checked = true;
  $pl('inputPlantillaNombre').value = d.nombre || '';
  const selIdioma = $pl('selectPlantillaIdioma');
  if (d.idioma && !Array.from(selIdioma.options).some((o) => o.value === d.idioma)) selIdioma.add(new Option(d.idioma, d.idioma));
  selIdioma.value = d.idioma || 'es';
  $pl('selectPlantillaHeaderTipo').value = d.header_tipo || 'NONE';
  $pl('selectPlantillaHeaderTipo').dispatchEvent(new Event('change'));
  $pl('inputPlantillaHeaderTexto').value = d.header_texto || '';
  $pl('inputPlantillaBody').value = d.body || '';
  $pl('inputPlantillaFooter').value = d.footer || '';
  $pl('inputPlantillaNota').value = d.nota || '';
  ejemplosPlantilla = [...(d.ejemplos || [])];
  botonesPlantilla = (d.botones || []).map((b) => ({ tipo: b.tipo, texto: b.texto || '', url: b.url || '', telefono: b.telefono || '' }));
  cuerpoPlantillaTocado = Boolean(d.body);
  renderBotonesPlantilla();
  actualizarFormularioPlantilla();
}

function mostrarAvisoFormularioPlantilla(texto, nivel = 'ok') {
  const box = $pl('solicitudPlantillaResultado');
  box.classList.remove('hidden', 'error', 'ok');
  box.classList.add(nivel);
  box.textContent = texto;
}

function pintarModelosPlantilla() {
  const cont = $pl('modelosPlantilla');
  cont.innerHTML = `${MODELOS_PLANTILLA.map((m) => `
    <button type="button" class="modelo-card" data-modelo="${m.id}">
      <span class="modelo-card-titulo">${escapeHtml(m.titulo)}</span>
      <span class="modelo-card-desc">${escapeHtml(m.descripcion)}</span>
      <span class="modelo-card-tipo">${ETIQUETAS_CATEGORIA_PLANTILLA[m.categoria]}</span>
    </button>`).join('')}
    <button type="button" class="modelo-card modelo-card-blanco" data-modelo="blanco">
      <span class="modelo-card-titulo">Empezar en blanco</span>
      <span class="modelo-card-desc">Escribo todo desde cero</span>
    </button>`;
  cont.querySelectorAll('[data-modelo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.modelo === 'blanco') {
        resetearFormularioPlantilla();
        $pl('inputPlantillaNombre').focus();
        return;
      }
      const m = MODELOS_PLANTILLA.find((x) => x.id === btn.dataset.modelo);
      cargarEnFormularioPlantilla(m);
      mostrarAvisoFormularioPlantilla(`Cargamos el modelo «${m.titulo}». Cámbialo a tu gusto: los textos de ejemplo (nombres, enlaces) son solo una guía.`);
      $pl('inputPlantillaNombre').focus();
    });
  });
}

/** Costo por mensaje en cada tarjeta de tipo (según el plan del cliente). */
function actualizarCostosCategoriasPlantilla() {
  document.querySelectorAll('[data-costo-categoria]').forEach((el) => {
    const cat = el.dataset.costoCategoria;
    let texto = '';
    if (misCreditos?.costos) {
      const c = misCreditos.costos[cat];
      const base = cat === 'AUTHENTICATION' ? c : c?.TEXTO;
      if (base) texto = `Desde ${formatearMoneda(base)} por mensaje de solo texto (sin IVA)`;
    } else if (misPlan?.aplica) {
      texto = 'Cada mensaje se descuenta de tu plan mensual';
    }
    el.textContent = texto;
    el.classList.toggle('hidden', !texto);
  });
}

// ---------- Envío ----------

$pl('formSolicitudPlantilla').addEventListener('submit', async (e) => {
  e.preventDefault();
  const box = $pl('solicitudPlantillaResultado');
  const f = leerFormularioPlantilla();
  const primerError = calcularChecklistPlantilla(f).find((i) => i.nivel === 'error');
  if (primerError) {
    mostrarErrorEnvio(box, primerError.texto, primerError.campo ? document.querySelector(primerError.campo) : null);
    return;
  }

  const btn = $pl('btnEnviarSolicitudPlantilla');
  btn.disabled = true;
  btn.classList.add('is-loading');
  box.classList.remove('hidden', 'error', 'ok');
  box.textContent = 'Enviando…';

  const formData = new FormData();
  formData.append('nombre', f.nombre);
  formData.append('categoria', f.categoria);
  formData.append('idioma', f.idioma);
  formData.append('header_tipo', f.headerTipo);
  formData.append('header_texto', f.headerTipo === 'TEXT' ? f.headerTexto : '');
  formData.append('body_texto', f.body);
  formData.append('footer_texto', f.footer);
  formData.append('botones_json', JSON.stringify(f.botones));
  formData.append('ejemplos_json', JSON.stringify(f.ejemplos));
  if (f.nota) formData.append('nota_cliente', f.nota);
  if (f.muestra && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(f.headerTipo)) formData.append('muestra_encabezado', f.muestra);

  try {
    const res = await fetch('/api/plantillas', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo enviar la solicitud');

    resetearFormularioPlantilla();
    mostrarAvisoFormularioPlantilla(`Solicitud «${data.solicitud.nombre}» enviada. Quedó en estado «Pendiente»: la revisamos y la mandamos a Meta. Sigue su avance en «Mis solicitudes»; te marcamos un punto en esta pestaña cuando cambie de estado.`);
    await cargarMisPlantillas();
    $pl('cardMisSolicitudes').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    mostrarErrorEnvio(box, err.message);
  } finally {
    btn.classList.remove('is-loading');
    actualizarFormularioPlantilla();
  }
});

// ---------- Mis solicitudes ----------

function renderResumenPlantilla(p) {
  const partes = [];
  if (p.header_tipo !== 'NONE') partes.push(`Encabezado: ${p.header_tipo}`);
  partes.push(p.body_texto.length > 80 ? `${p.body_texto.slice(0, 80)}…` : p.body_texto);
  if (p.botones?.length) partes.push(`${p.botones.length} botón(es)`);
  let resumen = escapeHtml(partes.join(' — '));
  if (p.header_media_url) {
    resumen += ` <a href="${escapeHtml(p.header_media_url)}" target="_blank" rel="noopener">ver muestra</a>`;
  }
  return resumen;
}

const CLAVE_ESTADOS_PLANTILLA = 'dl-plantillas-estados';

function leerEstadosVistosPlantilla() {
  try { return JSON.parse(lsGet(CLAVE_ESTADOS_PLANTILLA) || 'null'); } catch { return null; }
}

function marcarEstadosVistosPlantilla(solicitudes) {
  lsSet(CLAVE_ESTADOS_PLANTILLA, JSON.stringify(Object.fromEntries(solicitudes.map((s) => [s.id, s.estado]))));
}

/** Punto en la pestaña Plantillas cuando alguna solicitud cambió de estado desde la última vez que la miraste. */
function actualizarPuntoPlantillas(solicitudes) {
  const tab = document.querySelector('[data-tab="plantillas"]');
  if (!tab) return;
  const vistos = leerEstadosVistosPlantilla();
  const activa = $pl('tab-plantillas').classList.contains('active');
  if (activa || vistos === null) {
    marcarEstadosVistosPlantilla(solicitudes);
    tab.querySelector('.tab-aviso')?.remove();
    return;
  }
  const cambios = solicitudes.filter((s) => vistos[s.id] !== undefined && vistos[s.id] !== s.estado).length;
  let punto = tab.querySelector('.tab-aviso');
  if (cambios > 0 && !punto) {
    punto = document.createElement('span');
    punto.className = 'tab-aviso';
    tab.appendChild(punto);
  }
  if (punto) {
    punto.textContent = cambios > 0 ? String(cambios) : '';
    punto.setAttribute('aria-label', `${cambios} ${cambios === 1 ? 'solicitud cambió' : 'solicitudes cambiaron'} de estado`);
    if (cambios === 0) punto.remove();
  }
}

function pintarTablaMisPlantillas(solicitudes) {
  const tbody = $pl('tablaMisPlantillas');
  $pl('totalMisPlantillas').textContent = solicitudes.length;
  tbody.innerHTML = solicitudes.map((p) => `
    <tr class="fila-clicable" data-solicitud="${p.id}">
      <td>${escapeHtml(p.nombre)}</td>
      <td>${ETIQUETAS_CATEGORIA_PLANTILLA[p.categoria] || escapeHtml(p.categoria)}</td>
      <td><span class="estado-pill estado-${p.estado}">${ETIQUETAS_ESTADO_PLANTILLA[p.estado] || p.estado}</span></td>
      <td class="que-sigue">${escapeHtml(QUE_SIGUE_PLANTILLA[p.estado] || '')}</td>
      <td>${formatearFechaCorta(p.creado_en)}</td>
      <td><button type="button" class="btn btn-sm btn-outline" data-ver-solicitud="${p.id}">Ver detalle</button></td>
    </tr>
  `).join('') || `<tr><td colspan="6">
      <div class="empty-state">
        <div>Todavía no has pedido ninguna plantilla. Elige un modelo arriba o empieza en blanco.</div>
        <button type="button" class="btn btn-sm btn-primary" data-ir-form-plantilla style="margin-top: 12px;">Crear mi primera plantilla</button>
      </div>
    </td></tr>`;

  tbody.querySelectorAll('[data-solicitud]').forEach((tr) => {
    tr.addEventListener('click', () => abrirDetallePlantilla(Number(tr.dataset.solicitud)));
  });
}

async function cargarMisPlantillas() {
  const res = await fetch('/api/plantillas');
  const data = await res.json();
  solicitudesPlantillaCache = data.solicitudes;
  pintarTablaMisPlantillas(data.solicitudes);
  actualizarCostosCategoriasPlantilla();
  actualizarPuntoPlantillas(data.solicitudes);

  if (guia.activa) {
    guia.plantillas = data.solicitudes;
    actualizarDatalistPlantillas(guia.plantillas);
    actualizarGuia();
  }
}

// ---------- Detalle, duplicar y cancelar ----------

function siguienteNombreVersion(nombre) {
  const m = /^(.*)_v(\d+)$/.exec(nombre);
  return m ? `${m[1]}_v${Number(m[2]) + 1}` : `${nombre}_v2`;
}

function abrirDetallePlantilla(id) {
  const p = solicitudesPlantillaCache.find((s) => s.id === id);
  if (!p) return;
  const modal = $pl('modalDetallePlantilla');
  const previoFoco = document.activeElement;

  const filas = [];
  filas.push(`<div class="resumen-fila"><dt>Estado</dt><dd><span class="estado-pill estado-${p.estado}">${ETIQUETAS_ESTADO_PLANTILLA[p.estado] || p.estado}</span> <span class="muted">${escapeHtml(QUE_SIGUE_PLANTILLA[p.estado] || '')}</span></dd></div>`);
  if (p.estado === 'rechazada') {
    filas.push(`<div class="resumen-fila resumen-aviso"><dt>Por qué la rechazaron</dt><dd>${p.nota_admin ? escapeHtml(p.nota_admin) : 'Todavía no tenemos el motivo detallado. Escríbenos y te lo explicamos.'}<br /><span class="muted">Corrige lo indicado con «Duplicar y corregir» y envíala de nuevo.</span></dd></div>`);
  } else if (p.nota_admin) {
    filas.push(`<div class="resumen-fila"><dt>Nota de nuestro equipo</dt><dd>${escapeHtml(p.nota_admin)}</dd></div>`);
  }
  filas.push(`<div class="resumen-fila"><dt>Nombre · tipo · idioma</dt><dd>${escapeHtml(p.nombre)} · ${ETIQUETAS_CATEGORIA_PLANTILLA[p.categoria] || escapeHtml(p.categoria)} · ${escapeHtml(p.idioma)}</dd></div>`);
  filas.push(`<div class="resumen-fila"><dt>Número asignado</dt><dd>${escapeHtml(p.numero_asignado || 'Sin asignar todavía')}</dd></div>`);
  filas.push(`<div class="resumen-fila"><dt>Así se ve</dt><dd>${htmlVistaPreviaPlantilla({
    headerTipo: p.header_tipo, headerTexto: p.header_texto, headerUrl: p.header_media_url,
    body: p.body_texto, footer: p.footer_texto, ejemplos: p.ejemplos || [], botones: p.botones,
  })}</dd></div>`);
  if ((p.ejemplos || []).length > 0) {
    filas.push(`<div class="resumen-fila"><dt>Ejemplos que enviaste a Meta</dt><dd><ul class="resumen-lista">${p.ejemplos.map((e, i) => `<li>{{${i + 1}}} → ${escapeHtml(e)}</li>`).join('')}</ul></dd></div>`);
  }
  if (p.nota_cliente) filas.push(`<div class="resumen-fila"><dt>Tu nota</dt><dd>${escapeHtml(p.nota_cliente)}</dd></div>`);

  $pl('modalDetallePlantillaTitulo').textContent = `Solicitud «${p.nombre}»`;
  $pl('modalDetallePlantillaCuerpo').innerHTML = `<dl>${filas.join('')}</dl>`;
  $pl('modalDetallePlantillaCancelarSolicitud').classList.toggle('hidden', p.estado !== 'pendiente');
  modal.classList.remove('hidden');
  $pl('modalDetallePlantillaCerrar').focus();

  const cerrar = () => {
    modal.classList.add('hidden');
    document.removeEventListener('keydown', alTeclear);
    modal.removeEventListener('click', alClicFuera);
    if (previoFoco && previoFoco.focus) previoFoco.focus();
  };
  const alTeclear = (ev) => { if (ev.key === 'Escape') cerrar(); };
  const alClicFuera = (ev) => { if (ev.target === modal) cerrar(); };
  document.addEventListener('keydown', alTeclear);
  modal.addEventListener('click', alClicFuera);

  $pl('modalDetallePlantillaCerrar').onclick = cerrar;
  $pl('modalDetallePlantillaDuplicar').onclick = () => {
    cerrar();
    cargarEnFormularioPlantilla({
      categoria: p.categoria, nombre: siguienteNombreVersion(p.nombre), idioma: p.idioma,
      header_tipo: p.header_tipo, header_texto: p.header_texto, body: p.body_texto, footer: p.footer_texto,
      ejemplos: p.ejemplos, botones: p.botones, nota: p.nota_cliente,
    });
    const necesitaMuestra = ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(p.header_tipo);
    mostrarAvisoFormularioPlantilla(`Cargamos una copia de «${p.nombre}» para que la corrijas. La original no cambia.${necesitaMuestra ? ' Vuelve a subir el archivo de muestra del encabezado.' : ''}`);
    $pl('formSolicitudPlantilla').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $pl('inputPlantillaBody').focus({ preventScroll: true });
  };
  $pl('modalDetallePlantillaCancelarSolicitud').onclick = async () => {
    cerrar();
    const confirmado = await confirmarEnModal({
      titulo: '¿Cancelar esta solicitud?',
      cuerpoHtml: `<p>Vas a cancelar «${escapeHtml(p.nombre)}». No se enviará a Meta. Si cambias de idea, tendrás que pedirla de nuevo.</p>`,
      textoConfirmar: 'Sí, cancelar solicitud',
      textoVolver: 'No, mantenerla',
    });
    if (!confirmado) return;
    const res = await fetch(`/api/plantillas/${p.id}/cancelar`, { method: 'PATCH' });
    const data = await res.json().catch(() => ({}));
    mostrarAvisoFormularioPlantilla(res.ok ? `Cancelaste la solicitud «${p.nombre}».` : (data.error || 'No se pudo cancelar la solicitud'), res.ok ? 'ok' : 'error');
    cargarMisPlantillas();
  };
}

// Refresco suave: cada minuto, mientras la ventana se ve, revisa si alguna solicitud cambió de estado.
async function revisarCambiosPlantillas() {
  if (document.visibilityState !== 'visible' || esClienteAdmin) return;
  try {
    const res = await fetch('/api/plantillas');
    if (!res.ok) return;
    const data = await res.json();
    solicitudesPlantillaCache = data.solicitudes;
    if ($pl('tab-plantillas').classList.contains('active')) pintarTablaMisPlantillas(data.solicitudes);
    actualizarPuntoPlantillas(data.solicitudes);
  } catch { /* sin red: se reintenta en el próximo ciclo */ }
}
setTimeout(revisarCambiosPlantillas, 4000);
setInterval(revisarCambiosPlantillas, 60000);

function iniciarFormularioPlantilla() {
  pintarModelosPlantilla();
  renderBotonesPlantilla();
  actualizarFormularioPlantilla();
}

/** Números ya conectados por el admin — misma fuente que la pestaña Webhook. */
async function cargarNumerosParaSolicitudes() {
  const res = await fetch('/api/whatsapp/numeros');
  const data = await res.json();
  numerosAdminCache = data.numeros;
}

async function cargarSolicitudesAdmin() {
  await cargarNumerosParaSolicitudes();
  const estado = document.getElementById('filtroEstadoSolicitudes').value;
  const url = estado ? `/api/admin/plantillas?estado=${encodeURIComponent(estado)}` : '/api/admin/plantillas';
  const res = await fetch(url);
  const data = await res.json();
  const tbody = document.getElementById('tablaSolicitudesAdmin');
  document.getElementById('totalSolicitudesAdmin').textContent = data.solicitudes.length;

  const opcionesNumero = (seleccionadoId) => `<option value="">— Sin asignar —</option>` +
    numerosAdminCache.map((n) => `<option value="${n.id}" ${Number(seleccionadoId) === n.id ? 'selected' : ''}>${escapeHtml(n.etiqueta || n.phone_number_id)}</option>`).join('');

  const opcionesEstado = (actual) => Object.entries(ETIQUETAS_ESTADO_PLANTILLA)
    .map(([valor, etiqueta]) => `<option value="${valor}" ${valor === actual ? 'selected' : ''}>${etiqueta}</option>`)
    .join('');

  tbody.innerHTML = data.solicitudes.map((p) => `
    <tr>
      <td>${escapeHtml(p.cliente_nombre)}</td>
      <td>${escapeHtml(p.nombre)}</td>
      <td>${escapeHtml(p.categoria)}</td>
      <td>${renderResumenPlantilla(p)}</td>
      <td><select data-plantilla-numero="${p.id}" class="estado-factura-select">${opcionesNumero(p.whatsapp_numero_id)}</select></td>
      <td><select data-plantilla-estado="${p.id}" class="estado-factura-select">${opcionesEstado(p.estado)}</select></td>
      <td><input type="text" data-plantilla-nota="${p.id}" value="${escapeHtml(p.nota_admin || '')}" placeholder="Nota interna…" /></td>
      <td><button type="button" class="btn btn-sm btn-outline" data-plantilla-ver="${p.id}">Ver JSON</button></td>
    </tr>
  `).join('') || '<tr><td colspan="8" class="muted">No hay solicitudes con ese filtro.</td></tr>';

  tbody.querySelectorAll('[data-plantilla-estado]').forEach((sel) => {
    sel.addEventListener('change', (e) => actualizarSolicitudAdmin(e.target.dataset.plantillaEstado, { estado: e.target.value }));
  });
  tbody.querySelectorAll('[data-plantilla-numero]').forEach((sel) => {
    sel.addEventListener('change', (e) => actualizarSolicitudAdmin(e.target.dataset.plantillaNumero, { whatsapp_numero_id: e.target.value || null }));
  });
  tbody.querySelectorAll('[data-plantilla-nota]').forEach((inp) => {
    inp.addEventListener('blur', (e) => actualizarSolicitudAdmin(e.target.dataset.plantillaNota, { nota_admin: e.target.value }));
  });
  tbody.querySelectorAll('[data-plantilla-ver]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const solicitud = data.solicitudes.find((p) => p.id === Number(btn.dataset.plantillaVer));
      document.getElementById('jsonSolicitudAdmin').textContent = JSON.stringify(solicitud.componentes_meta, null, 2);

      const muestraCont = document.getElementById('muestraSolicitudAdmin');
      if (solicitud.header_media_url) {
        const url = solicitud.header_media_url;
        let visor;
        if (solicitud.header_tipo === 'VIDEO') {
          visor = `<video src="${url}" controls style="max-width: 320px; border-radius: 8px;"></video>`;
        } else if (solicitud.header_tipo === 'IMAGE') {
          visor = `<img src="${url}" alt="Muestra de encabezado" style="max-width: 320px; border-radius: 8px;" />`;
        } else {
          visor = `<a href="${url}" target="_blank" rel="noopener" class="btn btn-sm btn-outline">Descargar documento adjunto</a>`;
        }
        muestraCont.innerHTML = `<h3>Muestra del encabezado</h3>${visor}`;
        muestraCont.classList.remove('hidden');
      } else {
        muestraCont.innerHTML = '';
        muestraCont.classList.add('hidden');
      }

      document.getElementById('detalleSolicitudAdmin').classList.remove('hidden');
    });
  });
}

async function actualizarSolicitudAdmin(id, cambios) {
  const res = await fetch(`/api/admin/plantillas/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cambios),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    alert(data.error || 'No se pudo actualizar la solicitud');
  }
  cargarSolicitudesAdmin();
}

document.getElementById('filtroEstadoSolicitudes').addEventListener('change', () => cargarSolicitudesAdmin());
document.getElementById('btnCerrarDetalleSolicitud').addEventListener('click', () => {
  document.getElementById('detalleSolicitudAdmin').classList.add('hidden');
});

iniciarFormularioPlantilla();

// ==================== GUÍA DE PRIMEROS PASOS (empresas independientes) ====================
// Checklist global arriba del panel + "¿Cómo funciona?" plegable por pestaña.
// Todo se calcula en el navegador con endpoints que ya existen; el admin no
// la ve. Preferencias (minimizada/oculta/secciones plegadas) en localStorage,
// siempre con try/catch porque puede no estar disponible.

const GUIA_KEYS = { minimizada: 'dl-guia-minimizada', oculta: 'dl-guia-oculta', completada: 'dl-guia-completada' };
function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* sin storage: la guía igual funciona */ } }

const guia = { activa: false, conectado: false, plantillas: [], campanas: [], conversaciones: [] };

const GUIA_ICONO_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
const GUIA_ICONO_RELOJ = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
const GUIA_ICONO_CANDADO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

/** Cambia de pestaña reusando el handler de tabs existente (ver TABS arriba). */
function irAPestana(tab) {
  const btn = document.querySelector(`.tab-btn[data-tab="${tab}"]`);
  if (!btn || btn.classList.contains('hidden')) return;
  btn.click();
  window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

async function iniciarGuia(conectado) {
  guia.activa = true;
  guia.conectado = conectado;
  document.querySelectorAll('.guia-seccion').forEach(prepararGuiaSeccion);

  const panel = document.getElementById('guiaPrimerosPasos');
  if (lsGet(GUIA_KEYS.oculta) !== '1' && lsGet(GUIA_KEYS.completada) !== '1') {
    panel.classList.remove('hidden');
    aplicarGuiaMinimizada(lsGet(GUIA_KEYS.minimizada) === '1');
  }
  await refrescarDatosGuia();
}

async function refrescarDatosGuia() {
  const traer = (url) => fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const [p, c, v] = await Promise.all([traer('/api/plantillas'), traer('/api/campanas'), traer('/api/conversaciones')]);
  guia.plantillas = p?.solicitudes || [];
  guia.campanas = c?.campanas || [];
  guia.conversaciones = v?.conversaciones || [];
  actualizarDatalistPlantillas(guia.plantillas);
  actualizarGuia();
}

function aplicarGuiaMinimizada(minimizada) {
  const panel = document.getElementById('guiaPrimerosPasos');
  const btn = document.getElementById('btnGuiaMinimizar');
  panel.classList.toggle('minimizada', minimizada);
  btn.textContent = minimizada ? 'Continuar' : 'Minimizar';
  btn.setAttribute('aria-expanded', String(!minimizada));
}

function actualizarGuia() {
  if (!guia.activa) return;
  const panel = document.getElementById('guiaPrimerosPasos');
  if (panel.classList.contains('hidden')) return;

  const aprobada = guia.plantillas.some((p) => p.estado === 'lista_para_enviar');
  const bloqueoTexto = 'Disponible cuando tengas tu número de WhatsApp asignado.';
  const pasos = [
    {
      titulo: 'Pide tu primera plantilla',
      hecho: guia.plantillas.length > 0,
      detalle: guia.plantillas.length === 0
        ? 'Es el mensaje que vas a enviar; Meta tiene que aprobarlo.'
        : aprobada ? 'Aprobada: ya la puedes usar.' : 'En revisión: te avisamos cuando esté lista.',
      accion: { texto: 'Ir a Plantillas', tab: 'plantillas' },
    },
    {
      titulo: 'Número de WhatsApp asignado',
      hecho: guia.conectado,
      espera: !guia.conectado,
      detalle: guia.conectado ? 'Listo.' : 'Nuestro equipo te lo asigna cuando aprobamos tu plantilla. No tienes que hacer nada.',
    },
    {
      titulo: 'Activa tu plan',
      hecho: Boolean(misPlan?.aplica),
      detalle: misPlan?.aplica ? `Plan ${misPlan.plan.nombre}.` : 'Elige cuántos mensajes al mes necesitas.',
      accion: { texto: 'Ver planes', href: '/planes.html' },
    },
    {
      titulo: 'Carga tus contactos',
      hecho: contactos.length > 0,
      bloqueado: !guia.conectado,
      detalle: contactos.length > 0 ? `${contactos.length} contacto(s) cargado(s).` : 'Importa un archivo CSV o Excel con tus clientes.',
      accion: { texto: 'Ir a Contactos', tab: 'contactos' },
    },
    {
      titulo: 'Envía tu primera campaña',
      hecho: guia.campanas.length > 0,
      bloqueado: !guia.conectado,
      detalle: guia.campanas.length > 0 ? 'Listo.' : 'Elige la plantilla y los contactos, y envía.',
      accion: { texto: 'Ir a Nueva campaña', tab: 'campana' },
    },
    {
      titulo: 'Revisa las respuestas',
      hecho: guia.conversaciones.length > 0,
      bloqueado: !guia.conectado,
      detalle: guia.conversaciones.length > 0 ? 'Ya te respondieron.' : 'Aparecen aquí cuando alguien responde tu campaña.',
      accion: { texto: 'Ir a Webhook', tab: 'webhook' },
    },
  ];

  const hechos = pasos.filter((p) => p.hecho).length;
  document.getElementById('guiaConteo').textContent = `${hechos} de ${pasos.length}`;
  document.getElementById('guiaBarraRelleno').style.width = `${(hechos / pasos.length) * 100}%`;
  document.querySelector('#guiaPrimerosPasos .guia-barra').setAttribute('aria-valuenow', String(hechos));

  document.getElementById('guiaPasos').innerHTML = pasos.map((p, i) => {
    let icono = String(i + 1);
    let estadoSr = 'Pendiente';
    if (p.hecho) { icono = GUIA_ICONO_CHECK; estadoSr = 'Completado'; }
    else if (p.espera) { icono = GUIA_ICONO_RELOJ; estadoSr = 'En espera'; }
    else if (p.bloqueado) { icono = GUIA_ICONO_CANDADO; estadoSr = 'Bloqueado'; }

    let accion = '';
    if (!p.hecho && !p.bloqueado && p.accion) {
      accion = p.accion.href
        ? `<a class="btn btn-sm btn-outline guia-paso-accion" href="${p.accion.href}" target="_blank" rel="noopener">${p.accion.texto} →</a>`
        : `<button type="button" class="btn btn-sm btn-outline guia-paso-accion" data-ir-a="${p.accion.tab}">${p.accion.texto} →</button>`;
    }
    return `
      <li class="guia-paso${p.hecho ? ' hecho' : ''}">
        <span class="guia-paso-icono">${icono}</span>
        <div class="guia-paso-texto">
          <div class="guia-paso-titulo"><span class="sr-only">${estadoSr}: </span>${p.titulo}</div>
          <div class="guia-paso-detalle">${p.bloqueado && !p.hecho ? bloqueoTexto : p.detalle}</div>
        </div>
        ${accion}
      </li>`;
  }).join('');

  const completa = hechos === pasos.length;
  document.getElementById('guiaListo').classList.toggle('hidden', !completa);
  if (completa) lsSet(GUIA_KEYS.completada, '1');
}

/** "¿Cómo funciona esta sección?": abierto la primera vez, después recuerda lo que eligió el usuario. */
function prepararGuiaSeccion(det) {
  const clave = `dl-guia-seccion-${det.dataset.guia}`;
  det.classList.remove('hidden');
  det.open = lsGet(clave) !== '0';
  det.addEventListener('toggle', () => lsSet(clave, det.open ? '1' : '0'));
}

/** Sugiere en "Nueva campaña" las plantillas ya aprobadas, y completa el idioma al elegir una. */
function actualizarDatalistPlantillas(plantillas) {
  const aprobadas = plantillas.filter((p) => p.estado === 'lista_para_enviar');
  document.getElementById('plantillasAprobadas').innerHTML = aprobadas
    .map((p) => `<option value="${escapeHtml(p.nombre)}">${escapeHtml(`${p.categoria} · ${p.idioma}`)}</option>`)
    .join('');
  guia.plantillasAprobadas = aprobadas;
}

function alElegirPlantilla() {
  const nombre = document.getElementById('templateNombre').value.trim();
  const elegida = (guia.plantillasAprobadas || []).find((p) => p.nombre === nombre);
  if (elegida?.idioma) document.getElementById('templateIdioma').value = elegida.idioma;

  plantillaCuerpoActual = elegida?.body_texto || '';
  // Si aún no hay parámetros, se crean tantos como {{N}} pida la plantilla.
  const pedidos = cantidadParametrosDeCuerpo(plantillaCuerpoActual);
  if (pedidos > 0 && parametros.length === 0) {
    for (let i = 0; i < pedidos; i += 1) parametros.push({ tipo: 'nombre', valor: '', clave: '' });
  }
  renderParametros();
}

document.getElementById('templateNombre').addEventListener('change', alElegirPlantilla);
document.getElementById('templateNombre').addEventListener('input', () => {
  // Al escribir a mano un nombre que ya no coincide, se quita el texto de la plantilla anterior.
  const nombre = document.getElementById('templateNombre').value.trim();
  if (plantillaCuerpoActual && !(guia.plantillasAprobadas || []).some((p) => p.nombre === nombre)) {
    plantillaCuerpoActual = '';
    actualizarPanelParametros();
  }
});

/** CSV de ejemplo con las columnas que entiende la importación (ver /api/contactos/importar). */
function descargarCsvEjemplo() {
  // Mismo formato día/mes/año hora que entiende la importación (ver fechas.js).
  const enDias = (n, hora) => {
    const d = new Date(Date.now() + n * 86400000);
    return `${dosDigitos(d.getDate())}/${dosDigitos(d.getMonth() + 1)}/${d.getFullYear()} ${hora}`;
  };
  const filas = [
    'telefono,nombre,fecha_cita,fecha_envio',
    `3001234567,Ana Gómez,Martes 10:00 am,${enDias(7, '9:00')}`,
    `3109876543,Carlos Pérez,Miércoles 3:00 pm,${enDias(8, '3:30 p. m.')}`,
    '3205551234,Laura Díaz,,',
  ];
  const blob = new Blob(['﻿' + filas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ejemplo-contactos.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

document.getElementById('btnGuiaMinimizar').addEventListener('click', () => {
  const minimizada = !document.getElementById('guiaPrimerosPasos').classList.contains('minimizada');
  aplicarGuiaMinimizada(minimizada);
  lsSet(GUIA_KEYS.minimizada, minimizada ? '1' : '0');
});

document.getElementById('btnGuiaOcultar').addEventListener('click', () => {
  document.getElementById('guiaPrimerosPasos').classList.add('hidden');
  lsSet(GUIA_KEYS.oculta, '1');
});

// Acciones de la guía y de los empty states (delegado: esos botones se re-renderizan).
document.addEventListener('click', (e) => {
  const irA = e.target.closest('[data-ir-a]');
  if (irA) { irAPestana(irA.dataset.irA); return; }

  if (e.target.closest('[data-descargar-ejemplo]')) { descargarCsvEjemplo(); return; }

  if (e.target.closest('[data-ir-importar]')) {
    irAPestana('contactos');
    document.getElementById('formImportar').scrollIntoView({ block: 'center' });
    document.getElementById('inputArchivo').focus();
    return;
  }

  if (e.target.closest('[data-ir-form-plantilla]')) {
    document.getElementById('formSolicitudPlantilla').scrollIntoView({ block: 'start' });
    document.getElementById('inputPlantillaNombre').focus();
  }
});

// ==================== API PÚBLICA (LLAVES) ====================

const TEXTO_COBRO_API = {
  interna: 'Las llaves de Code Repair Tech son internas: los mensajes que salgan por ellas no se cobran.',
  factura: 'Los mensajes de esta empresa se suman a su factura mensual por mensaje enviado.',
  creditos_o_plan: 'Cada mensaje que salga por la API se descuenta de los créditos o del plan de la cuenta, igual que en una campaña. Si WhatsApp lo rechaza, no se cobra.',
};

function mostrarResultadoApi(mensaje, tipo) {
  const box = document.getElementById('apiLlaveResultado');
  box.classList.remove('hidden', 'error', 'ok');
  if (tipo) box.classList.add(tipo);
  box.textContent = mensaje;
}

function pintarEjemplosApi() {
  const base = window.location.origin;
  document.getElementById('apiEjemploCurl').textContent =
`curl -X POST ${base}/api/v1/mensajes \\
  -H "Authorization: Bearer TU_LLAVE" \\
  -H "Content-Type: application/json" \\
  -d '{
    "telefono": "3001234567",
    "plantilla": "recordatorio_cita",
    "parametros": ["Juan", "viernes 5:00 p. m."],
    "referencia_externa": "cita-8812"
  }'`;
  document.getElementById('apiEjemploJs').textContent =
`const res = await fetch('${base}/api/v1/mensajes', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ' + process.env.DAEMON_LEADS_API_KEY,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    telefono: '3001234567',
    plantilla: 'recordatorio_cita',
    parametros: ['Juan', 'viernes 5:00 p. m.'],
  }),
});
const mensaje = await res.json(); // { id, estado, ... }
// Luego: GET ${base}/api/v1/mensajes/<id> para ver si se entregó o se leyó`;
}

let selectorClientesApiCargado = false;

async function cargarSelectorClientesApi() {
  if (selectorClientesApiCargado) return;
  const [rEmp, rInd] = await Promise.all([fetch('/api/admin/empresas'), fetch('/api/admin/clientes-independientes')]);
  const empresas = rEmp.ok ? (await rEmp.json()).empresas : [];
  const independientes = rInd.ok ? (await rInd.json()).clientes : [];
  const select = document.getElementById('apiLlaveCliente');
  select.innerHTML =
    `<option value="" data-cobro="interna">Code Repair Tech: interna, no se cobra</option>` +
    (empresas.length ? `<optgroup label="Empresas gestionadas (factura)">${empresas.map((e) => `<option value="${e.id}" data-cobro="factura">${escapeHtml(e.nombre_negocio)}</option>`).join('')}</optgroup>` : '') +
    (independientes.length ? `<optgroup label="Empresas independientes (créditos o plan)">${independientes.map((c) => `<option value="${c.id}" data-cobro="creditos_o_plan">${escapeHtml(c.nombre_negocio || c.email)}</option>`).join('')}</optgroup>` : '');
  selectorClientesApiCargado = true;
  actualizarNotaCobroApi();
}

function actualizarNotaCobroApi() {
  let tipo = 'creditos_o_plan';
  if (esClienteAdmin) {
    const opcion = document.getElementById('apiLlaveCliente').selectedOptions[0];
    tipo = opcion?.dataset.cobro || 'interna';
  }
  document.getElementById('apiCobroNotaTexto').textContent = TEXTO_COBRO_API[tipo];
}

async function cargarLlavesApi() {
  pintarEjemplosApi();
  document.getElementById('apiLlaveClienteWrap').classList.toggle('hidden', !esClienteAdmin);
  document.querySelectorAll('.api-col-cuenta').forEach((th) => th.classList.toggle('hidden', !esClienteAdmin));
  if (esClienteAdmin) await cargarSelectorClientesApi();
  else actualizarNotaCobroApi();

  const res = await fetch('/api/llaves');
  if (!res.ok) return;
  const { llaves } = await res.json();
  const tbody = document.getElementById('tablaLlavesApi');
  const columnas = esClienteAdmin ? 6 : 5;
  if (llaves.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${columnas}"><div class="empty-state">Todavía no tienes llaves. Crea una para conectar tu primer sistema.</div></td></tr>`;
    return;
  }
  const etiquetaCobro = { interna: 'interna', factura: 'factura', creditos_o_plan: 'créditos/plan' };
  tbody.innerHTML = llaves.map((l) => `
    <tr>
      <td>${escapeHtml(l.nombre)}</td>
      ${esClienteAdmin ? `<td>${escapeHtml(l.cliente_nombre || '—')} <span class="muted">(${etiquetaCobro[l.tipo_cobro]})</span></td>` : ''}
      <td><code>${escapeHtml(l.prefijo)}…</code></td>
      <td>${l.ultimo_uso_en ? formatearFechaHora(l.ultimo_uso_en) : 'Nunca'}</td>
      <td>${l.revocada ? '<span class="badge badge-error">Revocada</span>' : '<span class="badge badge-ok">Activa</span>'}</td>
      <td>${l.revocada ? '' : `<button type="button" class="btn btn-sm btn-danger" data-revocar-llave="${l.id}">Revocar</button>`}</td>
    </tr>`).join('');
}

document.getElementById('apiLlaveCliente').addEventListener('change', actualizarNotaCobroApi);

document.getElementById('btnCrearLlave').addEventListener('click', async () => {
  const nombre = document.getElementById('apiLlaveNombre').value.trim();
  if (!nombre) {
    mostrarResultadoApi('Ponle un nombre a la llave para reconocerla después (ej: "Sistema de citas").', 'error');
    return;
  }
  const cuerpo = { nombre };
  if (esClienteAdmin) {
    const clienteId = document.getElementById('apiLlaveCliente').value;
    if (clienteId) cuerpo.cliente_id = Number(clienteId);
  }
  const btn = document.getElementById('btnCrearLlave');
  btn.disabled = true;
  try {
    const res = await fetch('/api/llaves', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) });
    const data = await res.json();
    if (!res.ok) {
      mostrarResultadoApi(data.error || 'No se pudo crear la llave.', 'error');
      return;
    }
    document.getElementById('apiLlaveNombre').value = '';
    document.getElementById('apiLlaveResultado').classList.add('hidden');
    document.getElementById('modalTokenApiValor').textContent = data.token;
    document.getElementById('modalTokenApi').classList.remove('hidden');
    cargarLlavesApi();
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('modalTokenApiCopiar').addEventListener('click', async (e) => {
  try {
    await navigator.clipboard.writeText(document.getElementById('modalTokenApiValor').textContent);
    e.target.textContent = '¡Copiada!';
    setTimeout(() => { e.target.textContent = 'Copiar llave'; }, 2000);
  } catch {
    e.target.textContent = 'Selecciónala y cópiala a mano';
  }
});

document.getElementById('modalTokenApiCerrar').addEventListener('click', () => {
  document.getElementById('modalTokenApi').classList.add('hidden');
  document.getElementById('modalTokenApiValor').textContent = '';
});

document.getElementById('tablaLlavesApi').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-revocar-llave]');
  if (!btn) return;
  if (btn.dataset.confirmar !== '1') {
    // Confirmación en dos toques (sin confirm() nativo): el sistema que la
    // use deja de poder enviar apenas se revoca.
    btn.dataset.confirmar = '1';
    btn.textContent = '¿Seguro? Toca otra vez';
    setTimeout(() => { if (btn.isConnected) { btn.dataset.confirmar = ''; btn.textContent = 'Revocar'; } }, 4000);
    return;
  }
  btn.disabled = true;
  const res = await fetch(`/api/llaves/${btn.dataset.revocarLlave}`, { method: 'DELETE' });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    mostrarResultadoApi(data.error || 'No se pudo revocar la llave.', 'error');
  }
  cargarLlavesApi();
});

// ==================== INIT ====================

(async () => {
  const conectado = await cargarConfig();
  if (!conectado) return; // pantalla "Conectar WhatsApp" ya se mostró — no hay nada más para cargar
  iniciarRefrescoEstadoCobro();
  cargarContactos();
  cargarListas();
  renderParametros();
  cargarConversaciones();
  setInterval(cargarConversaciones, 10000); // refresco periódico para el badge de "no leídos" en la pestaña
})();

// ==================== SEND (BETA) — DIRECT SEND DE META ====================
//
// Mensajes utility / authentication sin plantilla propia (ver directSend.js
// en el backend). Visible solo para el admin o para clientes a los que el
// admin se la active desde Empresas > Empresas independientes.

let dsIniciado = false;
let dsBotones = ['Confirmar', 'Reprogramar'];
let dsEnviando = false;

const DS_FORMATOS = {
  utility: [
    ['texto', 'Solo texto'],
    ['botones', 'Texto con botones de respuesta'],
    ['cta', 'Texto con botón de enlace'],
  ],
  authentication: [
    ['otp', 'Código con botón (OTP)'],
    ['texto', 'Solo texto (Meta detecta el código)'],
  ],
};

const dsEl = (id) => document.getElementById(id);

function dsTelefonos() {
  return dsEl('dsTelefonos').value.split(/[\n,;]+/).map((t) => t.trim()).filter(Boolean);
}

function dsLeerApps() {
  return dsEl('dsOtpApps').value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [package_name, signature_hash] = l.split(',').map((p) => (p || '').trim());
    return { package_name, signature_hash };
  });
}

/** Lo que se manda al backend (mismo formato que valida directSend.js). */
function dsLeerFormulario() {
  const categoria = dsEl('dsCategoria').value;
  const tipo = dsEl('dsTipo').value;
  const admiteEncabezado = categoria === 'utility' && tipo !== 'texto';
  const encTipo = admiteEncabezado ? dsEl('dsEncabezadoTipo').value : 'ninguno';
  const datos = {
    categoria,
    tipo,
    cuerpo: dsEl('dsCuerpo').value,
    encabezado: { tipo: encTipo, texto: encTipo === 'texto' ? dsEl('dsEncabezadoTexto').value : null },
    pie: admiteEncabezado ? dsEl('dsPie').value : '',
    telefonos: dsTelefonos(),
    ttl_segundos: dsEl('dsTtl').value || null,
    nombre_plantilla: categoria === 'utility' ? dsEl('dsNombrePlantilla').value.trim() : '',
  };
  if (esClienteAdmin && dsEl('dsNumero').value) datos.numero_id = dsEl('dsNumero').value;
  if (tipo === 'botones') datos.botones = dsBotones.map((titulo) => ({ titulo }));
  if (tipo === 'cta') datos.cta = { texto: dsEl('dsCtaTexto').value, url: dsEl('dsCtaUrl').value };
  if (tipo === 'otp') {
    const otpTipo = dsEl('dsOtpTipo').value;
    datos.otp = {
      codigo: dsEl('dsOtpCodigo').value.trim(),
      tipo: otpTipo,
      texto_boton: dsEl('dsOtpTextoBoton').value,
      expira_min: dsEl('dsOtpExpira').value || null,
    };
    if (otpTipo !== 'copy_code') {
      datos.otp.autofill_texto = dsEl('dsOtpAutofill').value;
      datos.otp.apps = dsLeerApps();
      if (otpTipo === 'zero_tap') datos.otp.acepta_zero_tap = dsEl('dsOtpZero').checked;
    }
  }
  return datos;
}

function dsRenderFormatos() {
  const categoria = dsEl('dsCategoria').value;
  const actual = dsEl('dsTipo').value;
  dsEl('dsTipo').innerHTML = DS_FORMATOS[categoria].map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
  if (DS_FORMATOS[categoria].some(([v]) => v === actual)) dsEl('dsTipo').value = actual;
}

function dsRenderBotones() {
  const lista = dsEl('dsBotonesLista');
  lista.innerHTML = dsBotones.map((t, i) => `
    <div class="ds-fila-boton">
      <input type="text" maxlength="20" value="${escapeHtml(t)}" data-ds-boton="${i}" aria-label="Botón ${i + 1}" />
      <button type="button" class="btn btn-sm btn-outline" data-ds-quitar="${i}" aria-label="Quitar botón ${i + 1}">${ICONO_ELIMINAR}</button>
    </div>`).join('');
  dsEl('dsAgregarBoton').disabled = dsBotones.length >= 10;
}

/** Muestra/oculta bloques según categoría, formato y encabezado. */
function dsActualizarVisibilidad() {
  const categoria = dsEl('dsCategoria').value;
  const tipo = dsEl('dsTipo').value;
  const admiteEncabezado = categoria === 'utility' && tipo !== 'texto';
  const encTipo = dsEl('dsEncabezadoTipo').value;
  dsEl('dsEncabezadoBloque').classList.toggle('hidden', !admiteEncabezado);
  dsEl('dsPieWrap').classList.toggle('hidden', !admiteEncabezado);
  dsEl('dsEncabezadoTextoWrap').classList.toggle('hidden', encTipo !== 'texto');
  dsEl('dsArchivoWrap').classList.toggle('hidden', !['image', 'video', 'document'].includes(encTipo));
  dsEl('dsArchivo').accept = { image: '.jpg,.jpeg,.png', video: '.mp4,.3gp', document: '.pdf' }[encTipo] || '';
  dsEl('dsBotonesBloque').classList.toggle('hidden', tipo !== 'botones');
  dsEl('dsCtaBloque').classList.toggle('hidden', tipo !== 'cta');
  dsEl('dsOtpBloque').classList.toggle('hidden', tipo !== 'otp');
  const otpTipo = dsEl('dsOtpTipo').value;
  dsEl('dsOtpAndroid').classList.toggle('hidden', otpTipo === 'copy_code');
  dsEl('dsOtpZeroWrap').classList.toggle('hidden', otpTipo !== 'zero_tap');
  dsEl('dsNombrePlantillaWrap').classList.toggle('hidden', categoria !== 'utility');
  dsEl('dsTtlAyuda').textContent = `Si no se entrega en este tiempo, se descarta. ${categoria === 'utility' ? 'Utility: 30 a 43200' : 'Authentication: 30 a 900'}.`;
  dsEl('dsContenidoAyuda').textContent = categoria === 'authentication'
    ? 'Incluye el código dentro del mensaje. Meta lo muestra con un botón para copiarlo o autocompletarlo.'
    : 'Escribe el mensaje tal como quieres que llegue. Sin variables: el texto va completo.';
}

function dsRenderPreview() {
  const d = dsLeerFormulario();
  const partes = [];
  if (d.encabezado.tipo === 'texto' && d.encabezado.texto) {
    partes.push(`<div class="wa-header-texto">${escapeHtml(d.encabezado.texto)}</div>`);
  } else if (['image', 'video', 'document'].includes(d.encabezado.tipo)) {
    const nombre = dsEl('dsArchivo').files[0]?.name;
    const etiqueta = { image: 'Imagen', video: 'Video', document: 'Documento' }[d.encabezado.tipo];
    partes.push(`<div class="wa-header-vacio">${etiqueta}${nombre ? `: ${escapeHtml(nombre)}` : ' (sin elegir)'}</div>`);
  }
  partes.push(d.cuerpo.trim()
    ? `<div class="wa-cuerpo">${escapeHtml(d.cuerpo)}</div>`
    : '<div class="wa-cuerpo wa-vacio">Escribe el mensaje…</div>');
  if (d.pie) partes.push(`<div class="wa-pie">${escapeHtml(d.pie)}</div>`);
  partes.push('<div class="wa-hora">ahora</div>');

  let botones = [];
  if (d.tipo === 'botones') botones = dsBotones.filter((t) => t.trim()).map((t) => escapeHtml(t));
  if (d.tipo === 'cta') botones = [`↗ ${escapeHtml(d.cta.texto || 'Botón de enlace')}`];
  if (d.tipo === 'otp') {
    const etiqueta = d.otp.tipo === 'copy_code' ? (d.otp.texto_boton || 'Copiar código') : (d.otp.autofill_texto || 'Autocompletar');
    botones = [escapeHtml(etiqueta)];
  }
  if (d.categoria === 'authentication' && d.tipo === 'texto' && /\b\d{4,6}\b/.test(d.cuerpo)) botones = ['Copiar código'];

  dsEl('dsPreview').innerHTML = `
    <div class="wa-chat">
      <div class="wa-burbuja">${partes.join('')}</div>
      ${botones.length ? `<div class="wa-botones">${botones.map((b) => `<div class="wa-boton">${b}</div>`).join('')}</div>` : ''}
    </div>`;

  const n = d.telefonos.length;
  dsEl('dsTelefonosConteo').textContent = `${n} ${n === 1 ? 'teléfono' : 'teléfonos'}${n > 50 ? ' (máximo 50)' : ''}`;
  dsEl('dsCuerpoConteo').textContent = `${d.cuerpo.length} / 1024`;
  dsRenderCosto(d);
}

function dsRenderCosto(d) {
  const n = d.telefonos.length || 1;
  const caja = dsEl('dsCosto');
  if (esClienteAdmin) {
    caja.textContent = 'Envíos internos: no se cobran.';
  } else if (misPlan?.aplica) {
    caja.textContent = `Usa ${n} ${n === 1 ? 'mensaje' : 'mensajes'} de tu plan.`;
  } else if (misCreditos?.aplica) {
    const c = misCreditos.costos;
    const enc = d.encabezado.tipo;
    const unitario = d.categoria === 'authentication'
      ? c.AUTHENTICATION
      : c.UTILITY[enc === 'video' ? 'VIDEO' : enc === 'image' || enc === 'document' ? 'IMAGEN' : 'TEXTO'];
    caja.textContent = `Costo estimado: $${(unitario * n).toLocaleString('es-CO')} COP (${n} × $${unitario.toLocaleString('es-CO')}). Si WhatsApp lo rechaza, no se cobra.`;
  } else {
    caja.textContent = '';
  }
}

async function dsCargarNumeros() {
  if (!esClienteAdmin) return;
  await cargarNumerosParaSolicitudes();
  dsEl('dsNumeroWrap').classList.remove('hidden');
  dsEl('dsNumero').innerHTML = numerosAdminCache
    .map((n) => `<option value="${n.id}">${escapeHtml(n.etiqueta || n.phone_number_id)}</option>`).join('')
    || '<option value="">Número activo de la cuenta</option>';
}

const DS_ESTADOS = { enviando: 'Enviando', enviado: 'Enviado', entregado: 'Entregado', leido: 'Leído', fallido: 'Fallido' };

async function dsCargarHistorial() {
  const res = await fetch('/api/direct-send/historial');
  if (!res.ok) return;
  const { envios } = await res.json();
  const filas = [];
  for (const e of envios) {
    for (const m of e.mensajes) {
      filas.push(`
        <tr>
          <td>${formatearFechaHora(e.creado_en)}</td>
          <td><strong>${escapeHtml(e.etiqueta)}</strong><div class="ds-cuerpo-celda">${escapeHtml((e.cuerpo || '').slice(0, 120))}</div></td>
          <td>${escapeHtml(m.telefono)}</td>
          <td><span class="estado-pill estado-${escapeHtml(m.estado)}">${DS_ESTADOS[m.estado] || escapeHtml(m.estado)}</span></td>
          <td>${m.error ? `<div class="ds-error">${escapeHtml(m.error)}</div>` : m.meta_template_id ? `<span class="muted">Plantilla Meta ${escapeHtml(m.meta_template_id)}</span>` : '—'}</td>
        </tr>`);
    }
  }
  dsEl('tablaDsHistorial').innerHTML = filas.join('') || '<tr><td colspan="5"><div class="empty-state">Todavía no has hecho envíos desde aquí.</div></td></tr>';
}

async function dsCargarPlantillas() {
  const tbody = dsEl('tablaDsPlantillas');
  tbody.innerHTML = '<tr><td colspan="5"><div class="empty-state">Consultando a Meta…</div></td></tr>';
  const qs = esClienteAdmin && dsEl('dsNumero').value ? `?numero_id=${encodeURIComponent(dsEl('dsNumero').value)}` : '';
  const res = await fetch(`/api/direct-send/plantillas-generadas${qs}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    tbody.innerHTML = `<tr><td colspan="5"><div class="empty-state">${escapeHtml(data.error || 'No se pudo consultar a Meta.')}</div></td></tr>`;
    return;
  }
  tbody.innerHTML = data.plantillas.map((p) => {
    const cuerpo = (p.components || []).find((c) => c.type === 'BODY')?.text || '';
    const cat = p.correct_category && p.correct_category !== p.category ? `${p.category} → ${p.correct_category}` : p.category;
    return `<tr>
      <td>${escapeHtml(p.name)}</td>
      <td>${escapeHtml(cat || '—')}</td>
      <td>${escapeHtml(p.status || '—')}</td>
      <td>${escapeHtml(p.language || '—')}</td>
      <td><div class="ds-cuerpo-celda">${escapeHtml(cuerpo.slice(0, 160))}</div></td>
    </tr>`;
  }).join('') || '<tr><td colspan="5"><div class="empty-state">Meta todavía no ha generado plantillas para esta cuenta.</div></td></tr>';
}

async function dsEnviar() {
  if (dsEnviando) return;
  const datos = dsLeerFormulario();
  const caja = dsEl('dsResultado');
  if (!datos.telefonos.length) {
    caja.className = 'result-box error';
    caja.textContent = 'Agrega al menos un teléfono.';
    return;
  }
  const fd = new FormData();
  fd.append('datos', JSON.stringify(datos));
  const archivo = dsEl('dsArchivo').files[0];
  if (archivo && ['image', 'video', 'document'].includes(datos.encabezado.tipo)) fd.append('archivo', archivo);

  dsEnviando = true;
  const btn = dsEl('btnDsEnviar');
  btn.disabled = true;
  caja.className = 'result-box';
  caja.textContent = `Enviando a ${datos.telefonos.length} ${datos.telefonos.length === 1 ? 'teléfono' : 'teléfonos'}…`;
  try {
    const res = await fetch('/api/direct-send/enviar', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && !data.resultados) {
      caja.className = 'result-box error';
      caja.textContent = data.error || 'No se pudo enviar.';
      return;
    }
    const fallidos = data.resultados.filter((r) => !r.ok);
    caja.className = `result-box ${fallidos.length ? (data.enviados ? '' : 'error') : 'ok'}`;
    caja.innerHTML = `<div><strong>${data.enviados} enviado${data.enviados === 1 ? '' : 's'}</strong>${fallidos.length ? `, ${fallidos.length} con error:` : '. WhatsApp los está entregando.'}`
      + (fallidos.length ? `<ul>${fallidos.slice(0, 5).map((f) => `<li>${escapeHtml(f.telefono)}: ${escapeHtml(f.error)}</li>`).join('')}</ul>` : '') + '</div>';
    dsCargarHistorial();
    if (!esClienteAdmin) {
      if (misPlan?.aplica) cargarMiPlan(); else cargarMisCreditos();
    }
  } finally {
    dsEnviando = false;
    btn.disabled = false;
  }
}

async function iniciarSendBeta() {
  if (!dsIniciado) {
    dsIniciado = true;
    dsRenderFormatos();
    dsRenderBotones();
    dsEl('dsCategoria').addEventListener('change', () => { dsRenderFormatos(); dsActualizarVisibilidad(); dsRenderPreview(); });
    ['dsTipo', 'dsEncabezadoTipo', 'dsOtpTipo'].forEach((id) => dsEl(id).addEventListener('change', () => { dsActualizarVisibilidad(); dsRenderPreview(); }));
    dsEl('tab-send-beta').addEventListener('input', dsRenderPreview);
    dsEl('dsArchivo').addEventListener('change', () => {
      dsEl('dsArchivoNombre').textContent = dsEl('dsArchivo').files[0]?.name || 'Ningún archivo';
      dsRenderPreview();
    });
    dsEl('dsBotonesLista').addEventListener('input', (e) => {
      if (e.target.dataset.dsBoton != null) dsBotones[Number(e.target.dataset.dsBoton)] = e.target.value;
    });
    dsEl('dsBotonesLista').addEventListener('click', (e) => {
      const quitar = e.target.closest('[data-ds-quitar]');
      if (!quitar) return;
      dsBotones.splice(Number(quitar.dataset.dsQuitar), 1);
      dsRenderBotones();
      dsRenderPreview();
    });
    dsEl('dsAgregarBoton').addEventListener('click', () => {
      if (dsBotones.length >= 10) return;
      dsBotones.push('');
      dsRenderBotones();
      dsEl('dsBotonesLista').querySelector(`[data-ds-boton="${dsBotones.length - 1}"]`)?.focus();
    });
    dsEl('btnDsEnviar').addEventListener('click', dsEnviar);
    dsEl('btnDsPlantillas').addEventListener('click', dsCargarPlantillas);
    await dsCargarNumeros();
  }
  dsActualizarVisibilidad();
  dsRenderPreview();
  dsCargarHistorial();
}
