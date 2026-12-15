import { systemPrompt } from './knowledge.js';

const TRASPASOS = new Set(['pasar_a_nicolas', 'escalar_soporte', 'marcar_no_interesado']);

const TOOLS = [
  {
    name: 'guardar_datos',
    description: 'Guarda o actualiza lo que sabes del cliente. Úsala cada vez que aprendas algo nuevo. Envía solo los campos que conozcas.',
    input_schema: {
      type: 'object',
      properties: {
        nombre: { type: 'string', description: 'Nombre de la persona' },
        negocio: { type: 'string', description: 'Nombre y tipo de negocio' },
        ciudad: { type: 'string' },
        necesidad: { type: 'string', description: 'Qué quiere resolver y qué solución le sirve' },
        presupuesto: { type: 'string', description: 'Presupuesto aproximado, tal como lo dijo' },
        urgencia: { type: 'string', description: 'Para cuándo lo necesita' },
        producto: { type: 'string', enum: ['web', 'daemon', 'golazo', 'filo', 'otro'], description: 'Producto de la consulta: web (páginas/software a la medida), daemon (Daemon Leads, mensajería masiva), golazo (app de canchas), filo (sistema de reservas para barberías), otro' },
        tipo_consulta: { type: 'string', enum: ['venta', 'soporte', 'atencion'], description: 'venta = quiere comprar/cotizar; soporte = algo no funciona o no sabe usarlo; atencion = pagos, cuentas, información, quejas' },
      },
    },
  },
  {
    name: 'pasar_a_nicolas',
    description: 'VENTAS: pasa el cliente a Nicolás para que cierre la venta (de cualquier producto). Úsala cuando pida cotización/precio exacto, pregunte cómo pagar o activar, quiera empezar, elija un plan, diga que no puede pagar todo de una, acepte llamada/demostración o pida hablar con una persona.',
    input_schema: {
      type: 'object',
      properties: {
        motivo: { type: 'string', description: 'Por qué está listo (ej: "pidió cotización de tienda online")' },
        resumen: { type: 'string', description: 'Resumen en 2-4 líneas: negocio, necesidad, presupuesto, urgencia, objeciones' },
        propuesta_sugerida: { type: 'string', description: 'Qué le propondrías y rango de precio sugerido' },
      },
      required: ['motivo', 'resumen'],
    },
  },
  {
    name: 'escalar_soporte',
    description: 'SOPORTE / ATENCIÓN: pasa el caso al equipo humano cuando no puedes resolverlo con la información que tienes (revisar una cuenta, pago, reserva, activación, error persistente, queja, reembolso, borrar cuenta, enlace de descarga). Úsala después de reunir los datos clave (máximo 2 preguntas).',
    input_schema: {
      type: 'object',
      properties: {
        producto: { type: 'string', enum: ['web', 'daemon', 'golazo', 'filo', 'otro'] },
        problema: { type: 'string', description: 'Qué pasa, en una línea' },
        datos: { type: 'string', description: 'Datos que dio el cliente para ubicar el caso (correo de la cuenta, nombre de la cancha o negocio, fecha de la reserva, mensaje de error, lo que ya intentó)' },
        urgente: { type: 'boolean', description: 'true si le impide trabajar/jugar hoy, hay dinero de por medio o está muy molesto' },
      },
      required: ['problema'],
    },
  },
  {
    name: 'marcar_no_interesado',
    description: 'El cliente dijo que no le interesa o pidió que no le escriban más.',
    input_schema: {
      type: 'object',
      properties: { razon: { type: 'string' }, pidio_baja: { type: 'boolean' } },
    },
  },
];

/**
 * Loop de conversación con herramientas.
 * `ctx` provee: cfg, contacto(), historial (mensajes ya en formato Claude),
 * ejecutarHerramienta(nombre, input) -> string. Devuelve el texto a enviar ('' si nada).
 */
export async function generarRespuesta({ cfg, apiKey, mensajes, contacto, ejecutarHerramienta }) {
  if (!apiKey) throw new Error('Falta la API key de Anthropic (configúrala en la pestaña Agente)');
  // Texto de cada vuelta. Al final se elige UNO (ver elegirTexto) para no mandar respuestas partidas ni repetidas.
  const rondas = [];
  let huboTraspaso = false;
  // El system prompt se fija UNA vez por respuesta: si cambiara entre vueltas (la ficha se
  // actualiza con guardar_datos), Claude rechaza los bloques de razonamiento ya generados.
  const system = systemPrompt(contacto(), cfg);
  for (let vuelta = 0; vuelta < 5; vuelta++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.modelo || 'claude-sonnet-5-5',
        max_tokens: 2048,
        thinking: { type: 'between_tools' },
        system,
        tools: TOOLS,
        messages: mensajes,
      }),
    });
    const res = await r.json();
    if (!r.ok) throw new Error(`Anthropic ${r.status}: ${res.error?.message || JSON.stringify(res)}`);

    const textos = res.content.filter((b) => b.type === 'text').map((b) => b.text.trim()).filter(Boolean);
    if (textos.length) rondas.push({ texto: textos.join('\n'), despuesDeTraspaso: huboTraspaso });

    // Si hay herramientas pedidas se ejecutan SIEMPRE, aunque stop_reason sea 'end_turn'
    // (Claude a veces lo devuelve así y antes se perdía la respuesta).
    const usos = res.content.filter((b) => b.type === 'tool_use');
    if (!usos.length) {
      if (!textos.length) console.error('[agente] vuelta sin texto:', res.stop_reason, JSON.stringify(res.content).slice(0, 300));
      break;
    }

    mensajes.push({ role: 'assistant', content: res.content });
    const resultados = [];
    for (const u of usos) {
      let out;
      try {
        out = await ejecutarHerramienta(u.name, u.input || {});
        if (TRASPASOS.has(u.name)) huboTraspaso = true;
      } catch (e) {
        console.error('[agente] error en herramienta', u.name, e);
        out = 'Error al ejecutar, continúa la conversación normalmente.';
      }
      resultados.push({ type: 'tool_result', tool_use_id: u.id, content: out });
    }
    mensajes.push({ role: 'user', content: resultados });
  }
  return elegirTexto(rondas);
}

/**
 * Claude a veces escribe la respuesta ANTES de una herramienta y otra vez (o un pedazo) DESPUÉS.
 * - Si hubo traspaso (escalar/pasar/no interesado): vale la despedida escrita después; si no hay, lo de antes.
 * - Si solo guardó datos: la versión más completa (la más larga), nunca las dos juntas.
 */
export function elegirTexto(rondas) {
  if (!rondas.length) return '';
  const despues = rondas.filter((r) => r.despuesDeTraspaso);
  const candidatas = despues.length ? despues : rondas;
  return candidatas.reduce((a, b) => (b.texto.length > a.texto.length ? b : a)).texto;
}
