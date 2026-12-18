// ==================== SEND (BETA) — DIRECT SEND DE META ====================
//
// Mensajes utility / authentication sin plantilla propia (ver directSend.js
// en el backend). Visible solo para el admin o para clientes a los que el
// admin se la active desde Empresas > Empresas independientes.
//
// Se carga después de app.js y reutiliza sus globales: contactos,
// cargarContactos, cargarListas, confirmarEnModal, escapeHtml, misPlan, etc.
// El servidor acepta hasta 50 teléfonos por petición; las listas más grandes
// salen en tandas desde aquí, todas dentro del mismo envío (campana_id).

const DS_TANDA = 50;
const DS_MAX_FILAS = 200; // contactos que se dibujan a la vez; el buscador llega al resto

let dsIniciado = false;
let dsCategoria = 'utility';
let dsTipo = 'texto';
let dsBotones = ['Confirmar', 'Reprogramar'];
let dsOrigen = 'contactos';
let dsListas = [];
let dsImagenUrl = null;
const dsSeleccion = new Set(); // ids de contactos elegidos
const dsAbiertos = new Set(); // envíos desplegados en el historial

let dsEnviando = false;
let dsDetener = false;
let dsSalidaConfirmada = false;
let dsTrabajo = null; // envío en curso o detenido con pendientes

const DS_FORMATOS = {
  utility: [
    ['texto', 'Solo texto'],
    ['imagen', 'Imagen y texto'],
    ['botones', 'Con botones de respuesta'],
    ['cta', 'Con botón de enlace'],
  ],
  authentication: [
    ['otp', 'Código con botón (OTP)'],
    ['texto', 'Solo texto'],
  ],
};

const DS_ESTADOS = { enviando: 'Enviando', enviado: 'Enviado', entregado: 'Entregado', leido: 'Leído', fallido: 'Fallido' };

const dsEl = (id) => document.getElementById(id);
const dsPlural = (n, uno, varios) => `${n.toLocaleString('es-CO')} ${n === 1 ? uno : varios}`;

// ---------- destinatarios ----------

/** Misma regla que normalizePhone del servidor (whatsapp.js). */
function dsNormalizar(crudo) {
  const digitos = String(crudo || '').replace(/\D/g, '');
  if (digitos.length < 10) return null;
  return digitos.startsWith('57') ? digitos : `57${digitos}`;
}

function dsEscritos() {
  const validos = [];
  const invalidos = [];
  for (const crudo of dsEl('dsTelefonos').value.split(/[\n,;]+/)) {
    const limpio = crudo.trim();
    if (!limpio) continue;
    const tel = dsNormalizar(limpio);
    if (tel) validos.push(tel);
    else invalidos.push(limpio);
  }
  return { validos, invalidos };
}

/** Teléfonos únicos: contactos marcados (en el orden de la lista) más los escritos a mano. */
function dsDestinatarios() {
  const telefonos = new Set(contactos.filter((c) => dsSeleccion.has(c.id)).map((c) => c.telefono));
  dsEscritos().validos.forEach((t) => telefonos.add(t));
  return [...telefonos];
}

/** Saca de la selección a quienes ya recibieron el mensaje, para que "Enviar" no lo repita. */
function dsQuitarEnviados(telefonos) {
  const enviados = new Set(telefonos);
  contactos.filter((c) => enviados.has(c.telefono)).forEach((c) => dsSeleccion.delete(c.id));
  const caja = dsEl('dsTelefonos');
  const quedan = caja.value.split(/[\n,;]+/).map((t) => t.trim()).filter((t) => t && !enviados.has(dsNormalizar(t)));
  caja.value = quedan.join('\n');
  dsRenderContactos();
}

function dsContactosFiltrados() {
  const q = dsEl('dsBuscar').value.trim().toLowerCase();
  if (!q) return contactos;
  return contactos.filter((c) => (c.nombre || '').toLowerCase().includes(q) || c.telefono.includes(q));
}

function dsRenderContactos() {
  const caja = dsEl('dsListaContactos');
  const filtrados = dsContactosFiltrados();
  dsEl('dsBarraContactos').classList.toggle('hidden', contactos.length === 0);
  dsEl('dsMarcarTodos').textContent = dsEl('dsBuscar').value.trim()
    ? `Seleccionar los ${filtrados.length} encontrados`
    : `Seleccionar todos (${contactos.length})`;
  dsEl('dsMarcarTodos').disabled = filtrados.length === 0;

  if (contactos.length === 0) {
    caja.innerHTML = `<div class="empty-state">Todavía no tienes contactos.
      <div class="ds-vacio-acciones"><button type="button" class="btn btn-sm btn-primary" data-ds-ir-origen="importar">Importar archivo</button></div></div>`;
    dsEl('dsListaNota').textContent = '';
    return;
  }
  caja.innerHTML = filtrados.slice(0, DS_MAX_FILAS).map((c) => `
    <div class="ds-contacto">
      <label class="ds-contacto-marcar">
        <input type="checkbox" data-ds-contacto="${c.id}" ${dsSeleccion.has(c.id) ? 'checked' : ''} />
        <span class="ds-contacto-nombre">${c.nombre ? escapeHtml(c.nombre) : '<span class="muted">Sin nombre</span>'}</span>
        <span class="ds-contacto-tel">${escapeHtml(c.telefono)}</span>
      </label>
      <button type="button" class="ds-contacto-eliminar" data-ds-eliminar="${c.id}" title="Eliminar contacto" aria-label="Eliminar a ${escapeHtml(c.nombre || c.telefono).replace(/"/g, '&quot;')}">${ICONO_ELIMINAR}</button>
    </div>`).join('') || '<div class="empty-state">Ningún contacto coincide con la búsqueda.</div>';
  dsEl('dsListaNota').textContent = filtrados.length > DS_MAX_FILAS
    ? `Se muestran ${DS_MAX_FILAS} de ${filtrados.length}. Usa el buscador para encontrar a los demás.`
    : '';
}

/** Borra el contacto de la base (la misma de la pestaña Contactos), no solo de este envío. */
async function dsEliminarContacto(id) {
  const contacto = contactos.find((c) => c.id === id);
  if (!contacto) return;
  const confirmado = await confirmarEnModal({
    titulo: '¿Eliminar este contacto?',
    cuerpoHtml: `<p><strong>${escapeHtml(contacto.nombre || 'Sin nombre')}</strong> (${escapeHtml(contacto.telefono)}) se borra también de la pestaña Contactos y de tus listas guardadas.</p>
      <p class="muted">Si solo quieres dejarlo fuera de este envío, quítale la marca.</p>`,
    textoConfirmar: 'Eliminar contacto',
    textoVolver: 'Cancelar',
  });
  if (!confirmado) return;
  const res = await fetch(`/api/contactos/${id}`, { method: 'DELETE' });
  if (!res.ok) {
    alert('No se pudo eliminar el contacto. Vuelve a intentar.');
    return;
  }
  dsSeleccion.delete(id);
  seleccionados.delete(id); // selección de la pestaña Contactos
  await cargarContactos();
  dsRenderContactos();
  dsCargarListas();
  cargarListas();
  dsActualizar();
}

async function dsCargarListas() {
  const res = await fetch('/api/listas');
  if (!res.ok) return;
  dsListas = (await res.json()).listas || [];
  dsEl('dsListas').innerHTML = dsListas.map((l) => `
    <div class="ds-lista-fila">
      <div class="ds-lista-datos">
        <strong>${escapeHtml(l.nombre)}</strong>
        <span class="muted">${dsPlural(l.total, 'contacto', 'contactos')}, importada el ${formatearFechaHora(l.creado_en)}</span>
      </div>
      <button type="button" class="btn btn-sm btn-outline" data-ds-usar-lista="${l.id}" ${l.total === 0 ? 'disabled' : ''}>Usar esta lista</button>
    </div>`).join('') || `<div class="empty-state">Todavía no hay listas guardadas. Cada archivo que importes queda aquí.
      <div class="ds-vacio-acciones"><button type="button" class="btn btn-sm btn-primary" data-ds-ir-origen="importar">Importar archivo</button></div></div>`;
}

function dsElegirOrigen(origen) {
  dsOrigen = origen;
  document.querySelectorAll('[data-ds-origen]').forEach((b) => {
    const activo = b.dataset.dsOrigen === origen;
    b.classList.toggle('activo', activo);
    b.setAttribute('aria-selected', String(activo));
    b.tabIndex = activo ? 0 : -1;
  });
  document.querySelectorAll('[data-ds-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.dsPanel !== origen));
}

async function dsImportar() {
  const input = dsEl('dsImportarArchivo');
  const caja = dsEl('dsImportarResultado');
  const archivo = input.files[0];
  if (!archivo) {
    caja.className = 'result-box error';
    caja.textContent = 'Elige primero un archivo CSV o Excel.';
    return;
  }
  const fd = new FormData();
  fd.append('archivo', archivo);
  const btn = dsEl('btnDsImportar');
  btn.disabled = true;
  btn.classList.add('is-loading');
  caja.className = 'result-box';
  caja.textContent = 'Importando…';
  try {
    const res = await fetch('/api/contactos/importar', { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo importar el archivo.');
    await cargarContactos();
    cargarListas();
    await dsCargarListas();
    (data.contacto_ids || []).forEach((id) => dsSeleccion.add(id));
    input.value = '';
    dsEl('dsImportarNombre').textContent = 'Ningún archivo seleccionado';
    caja.className = 'result-box ok';
    caja.textContent = `Importados ${data.importados} de ${data.total_filas} filas y seleccionados para este envío.`
      + (data.invalidos.length ? ` Números inválidos (omitidos): ${data.invalidos.slice(0, 5).join(', ')}${data.invalidos.length > 5 ? ` y ${data.invalidos.length - 5} más` : ''}.` : '');
    dsRenderContactos();
    dsActualizar();
  } catch (err) {
    caja.className = 'result-box error';
    caja.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
  }
}

// ---------- mensaje ----------

function dsLeerApps() {
  return dsEl('dsOtpApps').value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [package_name, signature_hash] = l.split(',').map((p) => (p || '').trim());
    return { package_name, signature_hash };
  });
}

/** Lo que se manda al backend (mismo formato que valida directSend.js), sin teléfonos. */
function dsLeerFormulario() {
  const categoria = dsCategoria;
  const tipo = dsTipo;
  const admiteEncabezado = categoria === 'utility' && tipo !== 'texto';
  // "Imagen y texto" es un atajo: para Meta es un mensaje con un botón de respuesta.
  const esImagen = tipo === 'imagen';
  const encTipo = esImagen ? 'image' : admiteEncabezado ? dsEl('dsEncabezadoTipo').value : 'ninguno';
  const datos = {
    categoria,
    tipo: esImagen ? 'botones' : tipo,
    cuerpo: dsEl('dsCuerpo').value,
    encabezado: { tipo: encTipo, texto: encTipo === 'texto' ? dsEl('dsEncabezadoTexto').value : null },
    pie: admiteEncabezado ? dsEl('dsPie').value : '',
    ttl_segundos: dsEl('dsTtl').value || null,
    nombre_plantilla: categoria === 'utility' ? dsEl('dsNombrePlantilla').value.trim() : '',
  };
  if (esClienteAdmin && dsEl('dsNumero').value) datos.numero_id = dsEl('dsNumero').value;
  if (tipo === 'botones') datos.botones = dsBotones.map((titulo) => ({ titulo }));
  if (esImagen) datos.botones = [{ titulo: dsEl('dsBotonImagen').value }];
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

/** El archivo elegido, solo si sirve para el encabezado actual (mismas extensiones que directSend.js). */
function dsArchivoDe(datos) {
  const validas = { image: /\.(jpe?g|png)$/i, video: /\.(mp4|3gpp?)$/i, document: /\.pdf$/i }[datos.encabezado.tipo];
  const archivo = dsEl('dsArchivo').files[0];
  return validas && archivo && validas.test(archivo.name) ? archivo : null;
}

function dsRenderFormatos() {
  const formatos = DS_FORMATOS[dsCategoria];
  if (!formatos.some(([v]) => v === dsTipo)) dsTipo = formatos[0][0];
  dsEl('dsFormatos').innerHTML = formatos.map(([v, t]) =>
    `<button type="button" class="chip-filtro${v === dsTipo ? ' activo' : ''}" data-ds-formato="${v}" aria-pressed="${v === dsTipo}">${t}</button>`).join('');
}

function dsRenderBotones() {
  dsEl('dsBotonesLista').innerHTML = dsBotones.map((t, i) => `
    <div class="ds-fila-boton">
      <input type="text" maxlength="20" value="${escapeHtml(t).replace(/"/g, '&quot;')}" data-ds-boton="${i}" aria-label="Botón ${i + 1}" />
      <button type="button" class="btn btn-sm btn-outline" data-ds-quitar="${i}" aria-label="Quitar botón ${i + 1}">${ICONO_ELIMINAR}</button>
    </div>`).join('');
  dsEl('dsAgregarBoton').disabled = dsBotones.length >= 10;
}

/** Muestra/oculta bloques según categoría, formato y encabezado. */
function dsActualizarVisibilidad() {
  const admiteEncabezado = dsCategoria === 'utility' && dsTipo !== 'texto';
  const esImagen = dsTipo === 'imagen';
  const encTipo = esImagen ? 'image' : dsEl('dsEncabezadoTipo').value;
  document.querySelector('label[for="dsArchivo"]').textContent = esImagen ? 'Seleccionar imagen' : 'Seleccionar archivo';
  dsEl('dsImagenAyuda').classList.toggle('hidden', !esImagen);
  dsEl('dsBotonImagenWrap').classList.toggle('hidden', !esImagen);
  dsEl('dsEncabezadoCampos').classList.toggle('hidden', esImagen);
  dsEl('dsEncabezadoBloque').classList.toggle('hidden', !admiteEncabezado);
  dsEl('dsPieWrap').classList.toggle('hidden', !admiteEncabezado);
  dsEl('dsEncabezadoTextoWrap').classList.toggle('hidden', encTipo !== 'texto');
  dsEl('dsArchivoWrap').classList.toggle('hidden', !['image', 'video', 'document'].includes(encTipo));
  dsEl('dsArchivo').accept = { image: '.jpg,.jpeg,.png', video: '.mp4,.3gp', document: '.pdf' }[encTipo] || '';
  dsEl('dsBotonesBloque').classList.toggle('hidden', dsTipo !== 'botones');
  dsEl('dsCtaBloque').classList.toggle('hidden', dsTipo !== 'cta');
  dsEl('dsOtpBloque').classList.toggle('hidden', dsTipo !== 'otp');
  const otpTipo = dsEl('dsOtpTipo').value;
  dsEl('dsOtpAndroid').classList.toggle('hidden', otpTipo === 'copy_code');
  dsEl('dsOtpZeroWrap').classList.toggle('hidden', otpTipo !== 'zero_tap');
  dsEl('dsNombrePlantillaWrap').classList.toggle('hidden', dsCategoria !== 'utility');
  dsEl('dsTtlAyuda').textContent = `Si no se entrega en este tiempo, se descarta. ${dsCategoria === 'utility' ? 'Utility: 30 a 43200' : 'Authentication: 30 a 900'}.`;
  dsEl('dsContenidoAyuda').textContent = dsCategoria === 'authentication'
    ? 'Incluye el código dentro del mensaje. Meta lo muestra con un botón para copiarlo o autocompletarlo.'
    : 'Todos reciben exactamente este texto.';
}

function dsRenderPreview(d) {
  const partes = [];
  if (d.encabezado.tipo === 'texto' && d.encabezado.texto) {
    partes.push(`<div class="wa-header-texto">${escapeHtml(d.encabezado.texto)}</div>`);
  } else if (['image', 'video', 'document'].includes(d.encabezado.tipo)) {
    const archivo = dsArchivoDe(d);
    const etiqueta = { image: 'Imagen', video: 'Video', document: 'Documento' }[d.encabezado.tipo];
    partes.push(d.encabezado.tipo === 'image' && archivo && dsImagenUrl
      ? `<img class="wa-header-media" src="${dsImagenUrl}" alt="Imagen del encabezado" />`
      : `<div class="wa-header-vacio">${etiqueta}${archivo ? `: ${escapeHtml(archivo.name)}` : ' (sin elegir)'}</div>`);
  }
  partes.push(d.cuerpo.trim()
    ? `<div class="wa-cuerpo">${escapeHtml(d.cuerpo)}</div>`
    : '<div class="wa-cuerpo wa-vacio">Escribe el mensaje…</div>');
  if (d.pie) partes.push(`<div class="wa-pie">${escapeHtml(d.pie)}</div>`);
  partes.push('<div class="wa-hora">ahora</div>');

  let botones = [];
  if (d.tipo === 'botones') botones = d.botones.filter((b) => b.titulo.trim()).map((b) => escapeHtml(b.titulo));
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
}

// ---------- revisión y costo ----------

/** Costo de `n` mensajes y si el saldo alcanza. El servidor vuelve a validarlo en cada tanda. */
function dsCosto(d, n) {
  if (esClienteAdmin) return { texto: 'Envío interno: no se cobra.', alcanza: true };
  if (misPlan?.aplica) {
    const entran = misPlan.contactosQueEntran?.[d.categoria.toUpperCase()] ?? 0;
    return {
      texto: `Usa ${dsPlural(n, 'mensaje', 'mensajes')} de tu plan.`,
      alcanza: n <= entran,
      falta: `Tu plan solo tiene cupo para ${dsPlural(entran, 'mensaje', 'mensajes')} más.`,
    };
  }
  if (misCreditos?.aplica) {
    const c = misCreditos.costos;
    const enc = d.encabezado.tipo;
    const unitario = d.categoria === 'authentication'
      ? c.AUTHENTICATION
      : c.UTILITY[enc === 'video' ? 'VIDEO' : enc === 'image' || enc === 'document' ? 'IMAGEN' : 'TEXTO'];
    const total = unitario * n;
    return {
      texto: `Costo estimado: $${total.toLocaleString('es-CO')} COP (${n.toLocaleString('es-CO')} × $${unitario.toLocaleString('es-CO')}). Lo que WhatsApp rechace no se cobra.`,
      alcanza: total <= misCreditos.creditos,
      falta: `No te alcanzan los créditos: necesitas ${total.toLocaleString('es-CO')} y tienes ${misCreditos.creditos.toLocaleString('es-CO')}.`,
    };
  }
  return { texto: '', alcanza: true };
}

function dsRevisar(d, telefonos) {
  const items = [];
  const punto = (ok, bien, mal) => items.push({ ok, texto: ok ? bien : mal });
  punto(Boolean(d.cuerpo.trim()), 'Mensaje escrito', 'Falta escribir el mensaje');
  if (['image', 'video', 'document'].includes(d.encabezado.tipo)) {
    const que = { image: 'la imagen', video: 'el video', document: 'el documento' }[d.encabezado.tipo];
    punto(Boolean(dsArchivoDe(d)), 'Archivo del encabezado listo', `Falta elegir ${que}`);
  }
  if (dsTipo === 'imagen') punto(Boolean(d.botones[0].titulo.trim()), 'Texto del botón listo', 'Falta el texto del botón');
  const { invalidos } = dsEscritos();
  if (invalidos.length) punto(false, '', `Corrige los números inválidos: ${invalidos.slice(0, 3).join(', ')}`);
  punto(telefonos.length > 0, dsPlural(telefonos.length, 'destinatario', 'destinatarios'), 'Falta elegir a quién enviarle');
  const costo = dsCosto(d, telefonos.length);
  if (telefonos.length && !costo.alcanza) punto(false, '', costo.falta);
  return { items, costo, listo: items.every((i) => i.ok) };
}

/** Redibuja todo lo que depende del mensaje o de la selección. */
function dsActualizar() {
  const d = dsLeerFormulario();
  const telefonos = dsDestinatarios();
  const n = telefonos.length;
  const tandas = Math.ceil(n / DS_TANDA);
  const { items, costo, listo } = dsRevisar(d, telefonos);
  dsRenderPreview(d);

  dsEl('dsCuerpoConteo').textContent = `${d.cuerpo.length} / 1024`;
  const { validos, invalidos } = dsEscritos();
  dsEl('dsTelefonosConteo').textContent = `${dsPlural(validos.length, 'número válido', 'números válidos')}${invalidos.length ? `, ${dsPlural(invalidos.length, 'inválido', 'inválidos')}: ${invalidos.slice(0, 3).join(', ')}` : ''}`;
  dsEl('dsTelefonosConteo').classList.toggle('ds-error', invalidos.length > 0);
  dsEl('dsTotal').textContent = dsPlural(n, 'seleccionado', 'seleccionados');
  dsEl('dsQuitarTodos').classList.toggle('hidden', n === 0);

  dsEl('dsResumen').textContent = n === 0
    ? 'Sin destinatarios todavía'
    : `${dsPlural(n, 'destinatario', 'destinatarios')}${tandas > 1 ? `, en ${tandas} tandas de ${DS_TANDA}` : ''}`;
  dsEl('dsCosto').textContent = n ? costo.texto : '';
  dsEl('dsChecklist').innerHTML = items.map((i) => `
    <li class="checklist-item ${i.ok ? 'checklist-ok' : 'checklist-error'}">
      <span class="checklist-icono" aria-hidden="true">${i.ok
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M20 6 9 17l-5-5" /></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16h.01" /></svg>'}</span>
      <span class="checklist-texto">${escapeHtml(i.texto)}</span>
    </li>`).join('');
  const btn = dsEl('btnDsEnviar');
  btn.disabled = dsEnviando || !listo;
  dsEl('btnDsEnviarTexto').textContent = n ? `Enviar a ${n.toLocaleString('es-CO')}` : 'Enviar';
}

// ---------- envío por tandas ----------

function dsPintarProgreso() {
  const t = dsTrabajo;
  const hechos = t.total - t.pendientes.length;
  const tanda = Math.floor(hechos / DS_TANDA) + 1;
  const tandas = Math.ceil(t.total / DS_TANDA);
  dsEl('dsBarra').max = t.total;
  dsEl('dsBarra').value = hechos;
  dsEl('dsProgresoTexto').textContent = dsDetener
    ? `Deteniendo: falta que termine la tanda ${tanda} de ${tandas}…`
    : `Enviando tanda ${Math.min(tanda, tandas)} de ${tandas}. ${t.enviados} enviados${t.fallidos ? `, ${t.fallidos} con error` : ''}.`;
  dsEl('dsTabProgreso').textContent = `${hechos}/${t.total}`;
}

function dsBloquear(enviando) {
  dsEnviando = enviando;
  dsEl('dsFormulario').disabled = enviando;
  dsEl('dsProgreso').classList.toggle('hidden', !enviando);
  dsEl('dsTabProgreso').classList.toggle('hidden', !enviando);
  dsEl('dsAccion').classList.toggle('hidden', enviando);
}

async function dsEjecutar() {
  const t = dsTrabajo;
  const caja = dsEl('dsResultado');
  let motivo = '';
  let incierto = false; // no sabemos si la última tanda salió

  dsDetener = false;
  dsEl('btnDsDetener').disabled = false;
  caja.className = 'result-box hidden';
  dsBloquear(true);
  try {
    while (t.pendientes.length && !dsDetener) {
      dsPintarProgreso();
      const lote = t.pendientes.slice(0, DS_TANDA);
      const fd = new FormData();
      fd.append('datos', JSON.stringify({ ...t.datos, telefonos: lote, campana_id: t.campanaId || undefined }));
      if (t.archivo && !t.campanaId) fd.append('archivo', t.archivo);

      let res;
      let data = {};
      try {
        res = await fetch('/api/direct-send/enviar', { method: 'POST', body: fd });
        data = await res.json().catch(() => ({}));
      } catch {
        incierto = true;
        motivo = 'Se perdió la conexión.';
        break;
      }
      if (!data.resultados) {
        incierto = res.status >= 500;
        motivo = data.error || `El servidor no respondió bien (${res.status}).`;
        break;
      }

      t.campanaId = data.campana_id;
      t.enviados += data.enviados;
      t.fallidos += data.fallidos;
      t.errores.push(...data.resultados.filter((r) => !r.ok));
      t.pendientes = t.pendientes.slice(lote.length);
      const rechazados = new Set(data.resultados.filter((r) => !r.ok).map((r) => r.telefono));
      dsQuitarEnviados(lote.filter((tel) => !rechazados.has(tel)));
      if (data.enviados === 0 && data.fallidos > 0 && t.pendientes.length) {
        motivo = 'WhatsApp rechazó toda la tanda, así que no se siguió con las demás.';
        break;
      }
    }
  } finally {
    dsBloquear(false);
    dsPintarResultado(motivo, incierto);
    dsActualizar();
    dsCargarHistorial();
    if (!esClienteAdmin) {
      if (misPlan?.aplica) await cargarMiPlan();
      else await cargarMisCreditos();
      dsActualizar();
    }
  }
}

function dsPintarResultado(motivo, incierto) {
  const t = dsTrabajo;
  const caja = dsEl('dsResultado');
  const quedan = t.pendientes.length;
  // Sin id de envío y sin saber si salió, repetir podría duplicar mensajes.
  const puedeSeguir = quedan > 0 && (t.campanaId || !incierto);
  const clase = !quedan && !t.fallidos ? 'ok' : t.enviados ? '' : 'error';
  caja.className = `result-box ${clase}`;
  caja.innerHTML = `<div>
      <strong>${dsPlural(t.enviados, 'mensaje enviado', 'mensajes enviados')}</strong>${t.fallidos ? `, ${t.fallidos} con error` : ''}.
      ${motivo ? `<p>${escapeHtml(motivo)}</p>` : ''}
      ${quedan ? `<p>Quedaron ${dsPlural(quedan, 'número', 'números')} sin enviar.</p>` : ''}
      ${quedan && !puedeSeguir ? '<p>Revisa «Envíos recientes» antes de volver a intentar, para no mandar mensajes repetidos.</p>' : ''}
      ${t.errores.length ? `<ul>${t.errores.slice(0, 5).map((f) => `<li>${escapeHtml(f.telefono)}: ${escapeHtml(f.error)}</li>`).join('')}</ul>` : ''}
      ${puedeSeguir ? `<div class="ds-resultado-acciones">
        <button type="button" class="btn btn-sm btn-primary" data-ds-continuar>Continuar con los ${quedan} pendientes</button>
        <span class="ayuda-pequena">Se manda el mismo mensaje que al empezar.</span></div>` : ''}
      ${t.enviados ? '<p class="ayuda-pequena">Quienes ya lo recibieron salieron de la selección.</p>' : ''}
    </div>`;
}

async function dsEnviar() {
  if (dsEnviando) return;
  const datos = dsLeerFormulario();
  const telefonos = dsDestinatarios();
  const { listo, costo } = dsRevisar(datos, telefonos);
  if (!listo) return;

  const tandas = Math.ceil(telefonos.length / DS_TANDA);
  const fila = (dt, dd, clase = '') => `<div class="resumen-fila ${clase}"><dt>${dt}</dt><dd>${dd}</dd></div>`;
  const confirmado = await confirmarEnModal({
    cuerpoHtml: `<dl>
      ${fila('Destinatarios', `${dsPlural(telefonos.length, 'número', 'números')}${tandas > 1 ? ` en ${tandas} tandas de ${DS_TANDA}` : ''}`)}
      ${fila('Mensaje', escapeHtml(datos.cuerpo).replace(/\n/g, '<br>'))}
      ${costo.texto ? fila('Costo', escapeHtml(costo.texto)) : ''}
      ${tandas > 1 ? fila('Mantén esta página abierta', 'Si la cierras o recargas, sales de tu cuenta o se bloquea el celular, las tandas que falten no se envían.', 'resumen-aviso') : ''}
    </dl>`,
    textoConfirmar: `Enviar a ${telefonos.length}`,
  });
  if (!confirmado) return;

  dsTrabajo = { datos, archivo: dsArchivoDe(datos), campanaId: null, pendientes: telefonos, total: telefonos.length, enviados: 0, fallidos: 0, errores: [] };
  await dsEjecutar();
}

// Mientras salen tandas, el navegador pide confirmación antes de cerrar o recargar.
window.addEventListener('beforeunload', (e) => {
  if (!dsEnviando || dsSalidaConfirmada) return;
  e.preventDefault();
  e.returnValue = '';
});

/** app.js la consulta antes de cerrar sesión. */
window.confirmarSalida = async () => {
  if (!dsEnviando) return true;
  const faltan = dsTrabajo.pendientes.length;
  const salir = await confirmarEnModal({
    titulo: 'Hay un envío en curso',
    cuerpoHtml: `<p>Faltan ${dsPlural(faltan, 'número', 'números')}. La tanda que está saliendo termina de enviarse, pero las siguientes no.</p>`,
    textoConfirmar: 'Cerrar sesión',
    textoVolver: 'Seguir enviando',
  });
  if (salir) {
    dsSalidaConfirmada = true;
    dsDetener = true;
  }
  return salir;
};

// ---------- historial y plantillas ----------

async function dsCargarHistorial() {
  const filtro = dsEl('dsHistorialVer');
  filtro.classList.toggle('hidden', !esClienteAdmin);
  const res = await fetch(`/api/direct-send/historial${esClienteAdmin ? `?ver=${filtro.value}` : ''}`);
  if (!res.ok) return;
  const { envios } = await res.json();
  dsEl('dsHistorial').innerHTML = envios.map((e) => {
    const contar = (estado) => e.conteo[estado] || 0;
    // Solo el admin recibe `cuenta`: de quién es, por dónde salió y con qué número o llave.
    const procedencia = e.cuenta
      ? [e.cuenta, e.origen === 'api' ? `API${e.llave ? ` (${e.llave})` : ''}` : 'Send', e.numero].filter(Boolean).join(' · ')
      : '';
    const pill = (estado, n, texto) => (n ? `<span class="estado-pill estado-${estado}">${n} ${texto}</span>` : '');
    return `
      <details class="ds-envio" data-ds-envio="${e.id}" ${dsAbiertos.has(e.id) ? 'open' : ''}>
        <summary>
          <span class="ds-envio-datos">
            <strong>${escapeHtml(e.etiqueta)}</strong>
            <span class="muted">${formatearFechaHora(e.creado_en)}, ${dsPlural(e.total, 'número', 'números')}</span>
            ${procedencia ? `<span class="muted">${escapeHtml(procedencia)}</span>` : ''}
            <span class="ds-envio-texto">${escapeHtml((e.cuerpo || '').slice(0, 120))}</span>
          </span>
          <span class="ds-envio-estados">
            ${pill('procesando', contar('enviando'), 'enviando')}
            ${pill('enviado', contar('enviado'), 'enviados')}
            ${pill('entregado', contar('entregado'), 'entregados')}
            ${pill('leido', contar('leido'), 'leídos')}
            ${pill('fallido', contar('fallido'), 'fallidos')}
          </span>
        </summary>
        <div class="table-wrap">
          <table class="tabla">
            <thead><tr><th>Teléfono</th><th>Estado</th><th>Detalle</th></tr></thead>
            <tbody>${e.mensajes.map((m) => `
              <tr>
                <td>${escapeHtml(m.telefono)}</td>
                <td><span class="estado-pill estado-${escapeHtml(m.estado)}">${DS_ESTADOS[m.estado] || escapeHtml(m.estado)}</span></td>
                <td>${m.error ? `<div class="ds-error">${escapeHtml(m.error)}</div>` : m.meta_template_id ? `<span class="muted">Plantilla Meta ${escapeHtml(m.meta_template_id)}</span>` : '—'}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
        ${e.total > e.mensajes.length ? `<p class="muted">Se muestran los ${e.mensajes.length} más recientes de ${e.total}.</p>` : ''}
      </details>`;
  }).join('') || `<div class="empty-state">${esClienteAdmin ? 'No hay envíos con ese filtro.' : 'Todavía no has hecho envíos desde aquí.'}</div>`;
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

// ---------- arranque ----------

async function dsCargarNumeros() {
  if (!esClienteAdmin) return;
  await cargarNumerosParaSolicitudes();
  dsEl('dsNumeroWrap').classList.remove('hidden');
  dsEl('dsNumero').innerHTML = numerosAdminCache
    .map((n) => `<option value="${n.id}">${escapeHtml(n.etiqueta || n.phone_number_id)}</option>`).join('')
    || '<option value="">Número activo de la cuenta</option>';
}

function dsConectarEventos() {
  const tab = dsEl('tab-send-beta');
  const refrescarMensaje = () => { dsActualizarVisibilidad(); dsActualizar(); };

  tab.addEventListener('input', (e) => {
    const boton = e.target.dataset.dsBoton;
    if (boton != null) dsBotones[Number(boton)] = e.target.value;
    if (e.target.id === 'dsBuscar') dsRenderContactos();
    else dsActualizar();
  });

  tab.addEventListener('change', (e) => {
    const el = e.target;
    if (el.name === 'dsCategoria') {
      dsCategoria = el.value;
      dsRenderFormatos();
      refrescarMensaje();
    } else if (el.id === 'dsEncabezadoTipo' || el.id === 'dsOtpTipo') {
      refrescarMensaje();
    } else if (el.id === 'dsArchivo') {
      const archivo = el.files[0];
      if (dsImagenUrl) URL.revokeObjectURL(dsImagenUrl);
      dsImagenUrl = archivo?.type.startsWith('image/') ? URL.createObjectURL(archivo) : null;
      dsEl('dsArchivoNombre').textContent = archivo?.name || 'Ningún archivo seleccionado';
      dsActualizar();
    } else if (el.id === 'dsImportarArchivo') {
      dsEl('dsImportarNombre').textContent = el.files[0]?.name || 'Ningún archivo seleccionado';
    } else if (el.dataset.dsContacto) {
      const id = Number(el.dataset.dsContacto);
      if (el.checked) dsSeleccion.add(id);
      else dsSeleccion.delete(id);
      dsActualizar();
    }
  });

  tab.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    if (d.dsEjemplo) {
      dsEl('dsBotonImagen').value = d.dsEjemplo;
      dsActualizar();
    } else if (d.dsFormato) {
      dsTipo = d.dsFormato;
      dsRenderFormatos();
      refrescarMensaje();
      dsEl('dsFormatos').querySelector('.activo')?.focus();
    } else if (d.dsEliminar) {
      dsEliminarContacto(Number(d.dsEliminar));
    } else if (d.dsOrigen) {
      dsElegirOrigen(d.dsOrigen);
    } else if (d.dsIrOrigen) {
      dsElegirOrigen(d.dsIrOrigen);
    } else if (d.dsQuitar != null) {
      dsBotones.splice(Number(d.dsQuitar), 1);
      dsRenderBotones();
      dsActualizar();
    } else if (d.dsUsarLista) {
      const lista = dsListas.find((l) => l.id === Number(d.dsUsarLista));
      const vivos = new Set(contactos.map((c) => c.id));
      lista.contacto_ids.filter((id) => vivos.has(id)).forEach((id) => dsSeleccion.add(id));
      b.textContent = 'Agregada';
      dsRenderContactos();
      dsActualizar();
    } else if (d.dsContinuar != null) {
      dsTrabajo.errores = [];
      dsEjecutar();
    }
  });

  // Flechas izquierda/derecha entre las pestañas de origen (patrón tablist).
  dsEl('dsOrigenes').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const orden = [...document.querySelectorAll('[data-ds-origen]')].map((b) => b.dataset.dsOrigen);
    const paso = e.key === 'ArrowRight' ? 1 : -1;
    dsElegirOrigen(orden[(orden.indexOf(dsOrigen) + paso + orden.length) % orden.length]);
    dsEl('dsOrigenes').querySelector('.activo').focus();
  });

  dsEl('dsHistorial').addEventListener('toggle', (e) => {
    const id = Number(e.target.dataset.dsEnvio);
    if (e.target.open) dsAbiertos.add(id);
    else dsAbiertos.delete(id);
  }, true);

  dsEl('dsAgregarBoton').addEventListener('click', () => {
    if (dsBotones.length >= 10) return;
    dsBotones.push('');
    dsRenderBotones();
    dsActualizar();
    dsEl('dsBotonesLista').querySelector(`[data-ds-boton="${dsBotones.length - 1}"]`)?.focus();
  });
  dsEl('dsMarcarTodos').addEventListener('click', () => {
    dsContactosFiltrados().forEach((c) => dsSeleccion.add(c.id));
    dsRenderContactos();
    dsActualizar();
  });
  dsEl('dsQuitarTodos').addEventListener('click', () => {
    dsSeleccion.clear();
    dsEl('dsTelefonos').value = '';
    dsRenderContactos();
    dsActualizar();
  });
  dsEl('btnDsImportar').addEventListener('click', dsImportar);
  dsEl('btnDsEnviar').addEventListener('click', dsEnviar);
  dsEl('btnDsDetener').addEventListener('click', () => {
    dsDetener = true;
    dsEl('btnDsDetener').disabled = true;
    dsPintarProgreso();
  });
  dsEl('btnDsActualizar').addEventListener('click', dsCargarHistorial);
  dsEl('dsHistorialVer').addEventListener('change', dsCargarHistorial);
  dsEl('btnDsPlantillas').addEventListener('click', dsCargarPlantillas);
}

async function iniciarSendBeta() {
  if (!dsIniciado) {
    dsIniciado = true;
    dsRenderFormatos();
    dsRenderBotones();
    dsElegirOrigen(dsOrigen);
    dsConectarEventos();
    await dsCargarNumeros();
  }
  dsActualizarVisibilidad();
  dsActualizar();
  if (dsEnviando) return; // no se toca la lista mientras salen tandas
  await cargarContactos();
  const vivos = new Set(contactos.map((c) => c.id));
  [...dsSeleccion].filter((id) => !vivos.has(id)).forEach((id) => dsSeleccion.delete(id));
  dsRenderContactos();
  dsCargarListas();
  dsActualizar();
  dsCargarHistorial();
}
