# Agente de ventas IA (Code Repair Tech) dentro de whatsapp-broadcast

Documento de referencia de todo lo construido e implantado en noviembre de 2026.
**No contiene claves ni contraseñas**: viven en la base de datos del VPS (`agente_config`) y en `.env`.

## 1. Qué es

Un agente de ventas por WhatsApp que usa Claude (API de Anthropic). Antes era el proyecto
standalone `crt-agente`; ahora vive **dentro de este repo** (`agente/`) y comparte el webhook, la base
SQLite, las credenciales de Meta y el login multi-cliente del broadcast.

Flujo completo:

```
Google Maps (negocios) ─► leads_prospectos ─► plantilla "presentacion_crt" (Meta)
                                                      │
                          el cliente toca "Sí, cuéntame" o escribe
                                                      │
        presentación corta con enlace ─► Claude conversa, califica, guarda ficha
                                                      │
        cuotas / cotización / "quiero empezar" / llamada ─► 🔥 alerta Telegram
                                                      │
                                   el agente se calla (modo humano); cierra Nicolás
```

Solo actúa para la cuenta dueña del agente (`AGENTE_EMAIL`; si no está definida, el primer admin) y solo en el número elegido en el panel. Cualquier otro número/cliente
del broadcast no se toca.

## 2. Código

| Archivo | Qué hace |
|---|---|
| `agente/index.js` | BD (tablas `agente_*`), hook del webhook, cola por teléfono, comandos del dueño (`#leads #ficha #tomar #devolver #cerrado #perdido #r`), envíos programados, reenvío, vigilante, alertas, resumen diario, router `/api/agente/*` |
| `agente/claude.js` | Llamada a Anthropic por `fetch` con bucle de herramientas (`guardar_datos`, `pasar_a_nicolas`, `marcar_no_interesado`) |
| `agente/knowledge.js` | Prompt/conocimiento por defecto (precios, tono, 11 reglas estrictas, cuotas, regla "ya tiene web"); editable desde el panel |
| `public/agente.js` + pestaña en `public/index.html` | Pestaña **Agente** del panel (solo visible para el dueño) |
| `server.js` | Monta `/api/agente`, llama a `alRecibirMensaje` en `procesarWebhookWhatsApp`, expone `agente` en `/api/auth/yo` |
| `leads.js` | Se añadieron `resenas`/`calificacion` y filtro de negocios operativos (Google Places) |
| `scripts/vps/` | Vigilante y backup que corren en el VPS (cron) |
| `scripts/maps-scrape.browser.js` | Extracción de teléfonos desde Google Maps con el navegador (ver §7) |

### Tablas (se crean solas al arrancar)
`agente_config` (una fila por cliente: activo, número, modelo, claves, prompt, plantilla, límite diario,
Telegram, dueño…), `agente_contactos` (ficha: estado `nuevo|contactado|conversando|caliente|cerrado|perdido|baja`,
modo `agente|humano`, nicho, `sitio_web`, `reenviado`…), `agente_chat` (historial para Claude),
`agente_programados` (envíos programados: `tipo` `primer|reenvio`, `ciudad`, `nicho`).
Además se añadieron columnas `resenas`, `calificacion` a `leads_prospectos`.
Los mensajes también se registran en `mensajes` para verlos en la pestaña Webhook.

### API del panel (`/api/agente/*`, solo dueño; el resto recibe 403)
`GET/PUT /config`, `GET /numeros`, `GET /estadisticas`, `GET /contactos`, `GET /conversacion/:tel`,
`POST /contactos/:tel/{tomar|devolver|cerrado|perdido|responder}`, `POST /prospectar`, `GET /prospectos`,
`POST /contactar` (con `prueba:true` no envía), `POST /programar`, `GET /programados`,
`DELETE /programados/:id`, `POST /probar-alertas`.

## 3. Comportamiento del agente (reglas importantes)

### Asistente general de la línea (desde dic-2026)
La línea es de Code Repair Tech y le escribe cualquiera, así que el agente hace recepción, ventas, atención y soporte
de primer nivel para **tres productos** (todo en `agente/knowledge.js`, un solo prompt):
- **Web/software a la medida** (precios "desde", portafolio, cuotas).
- **Daemon Leads** (mensajería masiva, `masivowa.duckdns.org`): qué es, planes reales de `planes_mensuales`
  (Básico 600 msj $72.000 … sin IVA), recarga por mensaje, reglas de Meta, soporte básico (plantillas rechazadas,
  mensajes fallidos).
- **Golazo** (app de canchas, `golazo-app.duckdns.org`): reglas de reservas (24 h cancelación gratis, último momento
  <8 h = anticipo 30 % sin cancelación, 30 min para subir comprobante, devoluciones las hace el dueño), mensualidad
  de dueños $100.000/30 días, soporte básico.
- Si no se sabe el producto, pregunta UNA vez. `guardar_datos` guarda `producto` (web|daemon|golazo|otro) y
  `tipo_consulta` (venta|soporte|atencion).
- **`escalar_soporte`** (herramienta nueva): soporte/atención que necesita revisar una cuenta, pago, reserva o activación,
  quejas, reembolsos. Pone el chat en modo humano y manda 🛠️/🚨 SOPORTE a Telegram con los datos recogidos.
  Ventas listas → `pasar_a_nicolas` (🔥, ahora con el producto en la alerta).
- La red `SENAL_CIERRE` NO aplica a soporte/atención ni a Golazo ("cómo pago", "cuota" ahí no son una compra).
- La detección de respuestas automáticas solo aplica a contactos a los que escribimos primero (`primer_contacto`);
  quien escribe por su cuenta siempre se atiende.
- Si Claude escribe antes y después de una herramienta, `elegirTexto()` (claude.js) manda UNA sola versión
  (la más completa, o la despedida si hubo traspaso), nunca partida ni repetida.
- Campañas por producto: `contactarProspectos(..., { producto: 'daemon' })` usa `plantilla_daemon` y marca el
  contacto con `producto = 'daemon'` (el botón "Sí, me interesa" dispara la intro de Daemon Leads). El reenvío
  automático solo aplica a `producto = 'web'`.

- **"Sí, cuéntame"** (primer toque del botón): mensaje fijo corto con el enlace de `crt_url` y una pregunta;
  después sigue Claude.
- **Cuotas / cierre:** si el cliente no puede pagar todo, pide cotización, quiere empezar, pide llamada…, el agente
  dice que sí se puede pagar en cuotas y pasa el cliente a Nicolás de inmediato (`pasar_a_nicolas`: ficha → `caliente`,
  modo `humano`, alerta Telegram).
- **Red de seguridad por código** (`SENAL_CIERRE`): si hay señal de compra y Claude no pasó al cliente, el sistema lo pasa.
- **Ya tiene web:** no ofrece web nueva; ofrece sistemas (citas, membresías, pedidos, inventario, mensajería…).
  Si solo tiene redes, sí ofrece web/landing. Se guarda `sitio_web` al enviar la presentación.
- **Nunca en silencio:** reintentos (3), mensaje de respaldo si todo falla + alerta ⚠️, y un **vigilante** cada minuto
  que reintenta clientes cuyo último mensaje lleva >2 min sin respuesta (20 h de ventana).
- **Respuestas automáticas de WhatsApp Business** ("Gracias por comunicarte…", "En este momento no podemos responder…"):
  `esRespuestaAutomatica()` las detecta, se guardan con `rol = 'auto'` y el agente NO contesta (un bot no habla con otro bot).
  El contacto sigue en `contactado`. Si después escribe una persona real, se atiende normal.
- **Notas de voz / archivos:** pide que lo escriban (no hay transcripción).
- **Modo humano (💬 en Telegram):** si el chat está en modo humano el agente no contesta y solo reenvía a Telegram.
  Se activa con "Tomar"/"Cerrado"/"Perdido" del panel o los comandos `#`.

## 4. Lecciones técnicas (errores ya resueltos)

1. Con el system prompt cambiando entre vueltas del bucle (la ficha se actualiza con `guardar_datos`), Anthropic rechaza
   los bloques `thinking`. Solución: fijar el `system` una vez por respuesta.
2. Con razonamiento activo por defecto, 600 `max_tokens` se gastaban "pensando" y no quedaba texto
   (`stop_reason: max_tokens`). Solución: `thinking: { type: 'between_tools' }` y `max_tokens: 2048`
   (este modelo no acepta `disabled`).
3. A veces la respuesta trae `tool_use` con `stop_reason: end_turn`: las herramientas se ejecutan siempre que existan.
4. Al editar JS desde scripts Python no usar `\b`/`\n` en cadenas normales (se convierten en caracteres de control).

## 5. Producción, configuración y campañas

Los datos de producción (servidor, accesos, rutas de backups, ids del número, cuenta dueña, campañas
y pendientes de seguridad) están en **`docs/privado/AGENTE-PRIVADO.md.enc`**, cifrado porque el repo
es público. Para leerlo:

```bash
npm run privado:abrir    # necesita la llave en .privado.key o en PRIVADO_KEY
```

Después de editar `docs/privado/AGENTE-PRIVADO.md`, cifra de nuevo con `npm run privado:cerrar` antes del commit.
El `.md` en claro nunca se sube (está en `.gitignore`).

Resumen público: el despliegue se hace con `scripts/vps/deploy.sh`, y el VPS corre la app con pm2 detrás de nginx.
Los scripts de vigilancia y backup que corren por cron están en `scripts/vps/`.

## 7. Prospección sin Google Places

Google Places quedó suspendido. Alternativa usada: abrir Google Maps en el navegador y leer cada ficha
(`scripts/maps-scrape.browser.js`): teléfono, reseñas y si tiene web. Luego se cargan a `leads_prospectos`
con `rubro = 'cmaps-neiva <rubro>'`, `direccion = 'Neiva, Huila'` y se programa con `POST /programar`
(`nicho: 'cmaps-neiva'`, `ciudad: 'Neiva'`). Puntaje de prioridad: sin web +60, solo redes +35, celular +25,
reseñas hasta +25. Solo se escribe a celulares colombianos (`573XXXXXXXXX`).

## 8. Monitoreo

Alertas por Telegram: cliente listo para cerrar (🔥), mensaje recibido con el chat en modo humano (💬), fallo del agente (⚠️),
servidor caído/reiniciado (🚨/⚠️/ℹ️/✅), fin de envío programado (📤) y **resumen diario a las 8:00 p. m.** hora Colombia.

## 9. Pendientes

- Corregir el texto del botón en Meta ("Sí, cuéntame") y crear/aprobar `seguimiento_crt`; luego ponerla en la pestaña Agente → "Plantilla de seguimiento".
- Monitor externo por si cae el VPS completo.
- Posible mejora: transcripción de notas de voz (Anthropic no procesa audio).
- Mucho envío en frío puede bajar la calidad del número en Meta: vigilar el WhatsApp Manager.
- Pendientes de seguridad y credenciales: ver el documento privado.
