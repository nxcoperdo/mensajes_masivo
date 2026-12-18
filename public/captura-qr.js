// ==================== CAPTURAR CONTACTOS (QR) ====================
//
// Pantalla de capturaQr.js (ver el backend). Se carga después de app.js y
// reutiliza sus globales: escapeHtml y cargarContactos.

(() => {
  const QR_MAX_FILAS = 300; // filas que se dibujan a la vez; el buscador llega al resto
  const $q = (id) => document.getElementById(id);
  const marcados = new Set();
  let contactos = [];
  let sinNumero = 0;
  let sondeo = null;

  const mostrar = (bloque) => {
    ['qrInicio', 'qrProceso', 'qrResultado'].forEach((id) => $q(id).classList.toggle('hidden', id !== bloque));
  };

  function detenerSondeo() {
    clearInterval(sondeo);
    sondeo = null;
  }

  function volverAlInicio(error) {
    detenerSondeo();
    contactos = [];
    marcados.clear();
    $q('qrAcepta').checked = false;
    $q('qrIniciar').disabled = true;
    mostrar('qrInicio');
    if (error) alert(error);
  }

  async function revisarEstado() {
    let e;
    try {
      const res = await fetch('/api/captura-qr/estado');
      if (!res.ok) return;
      e = await res.json();
    } catch {
      return; // sin red: se reintenta en el próximo ciclo
    }

    if (e.fase === 'inactiva') {
      if (sondeo) volverAlInicio();
      return;
    }
    if (e.fase === 'error') {
      await fetch('/api/captura-qr/cancelar', { method: 'POST' });
      volverAlInicio(e.error);
      return;
    }
    if (e.fase === 'listo') {
      detenerSondeo();
      await cargarResultado(e.aviso);
      return;
    }

    mostrar('qrProceso');
    if (!sondeo) sondeo = setInterval(revisarEstado, 2000);
    const imagen = $q('qrImagen');
    imagen.classList.toggle('hidden', !e.qr);
    if (e.qr) imagen.src = e.qr;
    $q('qrMensaje').textContent = e.fase === 'qr'
      ? 'En tu teléfono abre WhatsApp → Dispositivos vinculados → Vincular un dispositivo, y escanea este código.'
      : e.fase === 'leyendo'
        ? `Leyendo tus chats y grupos… ${e.conteo?.chats || 0} chats y ${e.conteo?.grupos || 0} grupos hasta ahora. Puede tardar unos minutos; no cierres esta página.`
        : 'Conectando con WhatsApp…';
  }

  async function cargarResultado(aviso) {
    const res = await fetch('/api/captura-qr/resultado');
    if (!res.ok) return volverAlInicio();
    const data = await res.json();
    contactos = data.contactos;
    sinNumero = data.sinNumero;
    marcados.clear();
    mostrar('qrResultado');
    $q('qrTotal').textContent = contactos.length;
    const extranjeros = contactos.filter((c) => !c.colombiano).length;
    $q('qrResumen').textContent = [
      'La sesión ya se cerró. La lista se borra sola en 30 minutos: descárgala o agrégala antes.',
      sinNumero > 0 ? `Personas con el número oculto por WhatsApp (no aparecen): ${sinNumero}.` : '',
      extranjeros > 0 ? `Números que no son celulares colombianos (salen en el CSV, pero no se pueden agregar a Contactos): ${extranjeros}.` : '',
      'WhatsApp decide cuánto historial entrega, así que pueden faltar chats antiguos.',
      aviso || '',
    ].filter(Boolean).join(' ');
    $q('qrAgregarResultado').classList.add('hidden');
    pintar();
  }

  function filtrados() {
    const filtro = $q('qrFiltro').value;
    const texto = $q('qrBuscar').value.trim().toLowerCase();
    return contactos.filter((c) =>
      (filtro === 'todos' || (filtro === 'escribio' && c.escribio) || (filtro === 'chat' && c.chat) || (filtro === 'grupo' && c.grupos.length > 0)) &&
      (!texto || `${c.nombre} ${c.telefono} ${c.grupos.join(' ')}`.toLowerCase().includes(texto)));
  }

  function origenDe(c) {
    const partes = [];
    if (c.escribio) partes.push('Te escribió');
    else if (c.chat) partes.push('Chat');
    if (c.grupos.length > 0) partes.push(`Grupos: ${c.grupos.join(', ')}`);
    return partes.join(' · ');
  }

  function actualizarBotonAgregar() {
    $q('qrAgregar').disabled = marcados.size === 0;
    $q('qrAgregar').textContent = marcados.size > 0 ? `Agregar ${marcados.size} a Contactos` : 'Agregar a Contactos';
  }

  function pintar() {
    const lista = filtrados();
    $q('qrTabla').innerHTML = lista.slice(0, QR_MAX_FILAS).map((c) => `
      <tr>
        <td><input type="checkbox" data-qr-tel="${escapeHtml(c.telefono)}" aria-label="Marcar ${escapeHtml(c.nombre || c.telefono)}" ${marcados.has(c.telefono) ? 'checked' : ''} ${c.colombiano ? '' : 'disabled'} /></td>
        <td>${escapeHtml(c.nombre || '—')}</td>
        <td>+${escapeHtml(c.telefono)}</td>
        <td>${escapeHtml(origenDe(c))}</td>
      </tr>`).join('') || '<tr><td colspan="4"><div class="empty-state">No hay números con ese filtro.</div></td></tr>';
    $q('qrMasFilas').textContent = lista.length > QR_MAX_FILAS
      ? `Se muestran ${QR_MAX_FILAS} de ${lista.length}. "Marcar todos" incluye los que no se ven.`
      : '';
    const marcables = lista.filter((c) => c.colombiano);
    $q('qrMarcarTodos').checked = marcables.length > 0 && marcables.every((c) => marcados.has(c.telefono));
    actualizarBotonAgregar();
  }

  /** Comillas para CSV y apóstrofo contra fórmulas de Excel (los nombres los escribe gente ajena). */
  const celda = (valor) => {
    const texto = String(valor ?? '');
    return `"${(/^[=+\-@\t\r]/.test(texto) ? `'${texto}` : texto).replace(/"/g, '""')}"`;
  };

  $q('qrDescargar').addEventListener('click', () => {
    const filas = [['telefono', 'nombre', 'me_escribio', 'grupos'], ...filtrados().map((c) => [c.telefono, c.nombre, c.escribio ? 'si' : 'no', c.grupos.join(' | ')])];
    const blob = new Blob([`﻿${filas.map((f) => f.map(celda).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const enlace = document.createElement('a');
    enlace.href = URL.createObjectURL(blob);
    enlace.download = 'contactos-whatsapp.csv';
    enlace.click();
    URL.revokeObjectURL(enlace.href);
  });

  $q('qrAgregar').addEventListener('click', async () => {
    const boton = $q('qrAgregar');
    boton.disabled = true;
    const res = await fetch('/api/captura-qr/agregar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ telefonos: [...marcados] }),
    });
    const data = await res.json().catch(() => ({}));
    const aviso = $q('qrAgregarResultado');
    aviso.className = `param-aviso${res.ok ? '' : ' param-aviso-warn'}`;
    aviso.textContent = res.ok
      ? `Se agregaron ${data.agregados} contactos${data.ya_estaban ? ` (${data.ya_estaban} ya estaban)` : ''}.`
      : (data.error || 'No se pudieron agregar');
    if (res.ok) {
      marcados.clear();
      pintar();
      cargarContactos();
    } else {
      actualizarBotonAgregar();
    }
  });

  $q('qrTabla').addEventListener('change', (e) => {
    const telefono = e.target.dataset.qrTel;
    if (!telefono) return;
    if (e.target.checked) marcados.add(telefono);
    else marcados.delete(telefono);
    actualizarBotonAgregar();
  });

  $q('qrMarcarTodos').addEventListener('change', (e) => {
    filtrados().filter((c) => c.colombiano).forEach((c) => (e.target.checked ? marcados.add(c.telefono) : marcados.delete(c.telefono)));
    pintar();
  });
  $q('qrFiltro').addEventListener('change', pintar);
  $q('qrBuscar').addEventListener('input', pintar);

  $q('qrAcepta').addEventListener('change', (e) => { $q('qrIniciar').disabled = !e.target.checked; });

  $q('qrIniciar').addEventListener('click', async () => {
    $q('qrIniciar').disabled = true;
    const res = await fetch('/api/captura-qr/iniciar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ acepta: $q('qrAcepta').checked }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      volverAlInicio(data.error || 'No se pudo iniciar la captura');
      return;
    }
    mostrar('qrProceso');
    $q('qrImagen').classList.add('hidden');
    $q('qrMensaje').textContent = 'Conectando con WhatsApp…';
    detenerSondeo();
    sondeo = setInterval(revisarEstado, 2000);
  });

  async function cancelar() {
    detenerSondeo();
    await fetch('/api/captura-qr/cancelar', { method: 'POST' });
    volverAlInicio();
  }
  $q('qrCancelar').addEventListener('click', cancelar);
  $q('qrNueva').addEventListener('click', cancelar);

  // Al entrar a la pestaña se retoma una captura en curso o una lista todavía disponible.
  $q('tabBtnCapturaQr').addEventListener('click', () => {
    if (!sondeo && contactos.length === 0) revisarEstado();
  });
})();
