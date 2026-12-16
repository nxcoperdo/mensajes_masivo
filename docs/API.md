# API de mensajes de Daemon Leads (v1)

La API conecta cualquier sistema (una agenda de citas, una tienda, un CRM, una app de Code Repair Tech) con Daemon Leads. Ese sistema manda **plantillas de WhatsApp aprobadas** automáticamente y después consulta si se entregaron o se leyeron.

> **Versión:** v1, diciembre de 2026
> **URL base:** `https://<tu-dominio>/api/v1`. Es el mismo dominio del panel.
> **Formato:** JSON en UTF-8, tanto en las peticiones como en las respuestas.
> **Página pública para integradores:** `https://<tu-dominio>/api-docs.html`. Tiene el mismo contenido de la parte A, sin la guía interna.

## Contenido

**Parte A: referencia para quien integra**
1. [Inicio rápido](#1-inicio-rápido)
2. [Autenticación](#2-autenticación)
3. [Conceptos](#3-conceptos)
4. [Endpoints](#4-endpoints)
5. [Errores](#5-errores)
6. [Límites de uso](#6-límites-de-uso)
7. [Idempotencia y reintentos](#7-idempotencia-y-reintentos)
8. [Ejemplos por lenguaje](#8-ejemplos-por-lenguaje)
9. [Receta: recordatorios de cita](#9-receta-recordatorios-de-cita-de-una-barbería)
10. [Buenas prácticas y seguridad](#10-buenas-prácticas-y-seguridad)

**Parte B: guía interna de Code Repair Tech**

11. [Los tres usos de la API y cómo se cobran](#11-los-tres-usos-de-la-api-y-cómo-se-cobran)
12. [Cómo poner en marcha cada caso](#12-cómo-poner-en-marcha-cada-caso)
13. [Cómo funciona por dentro](#13-cómo-funciona-por-dentro)
14. [Despliegue y operación](#14-despliegue-y-operación)
15. [Solución de problemas](#15-solución-de-problemas)
16. [Limitaciones conocidas y siguientes pasos](#16-limitaciones-conocidas-y-siguientes-pasos)
17. [Historial de cambios](#17-historial-de-cambios)
18. [Send (beta): Direct Send de Meta](#18-send-beta-direct-send-de-meta)

---

# Parte A: referencia para quien integra

## 1. Inicio rápido

Para enviar tu primer mensaje necesitas:

1. **Una cuenta conectada** en Daemon Leads, con un número de WhatsApp asignado.
2. **Una plantilla aprobada.** En el panel, la pestaña **Plantillas** debe mostrarla como *Lista para enviar*. WhatsApp no permite iniciar una conversación con texto libre, solo con plantillas.
3. **Una llave de API.** En el panel, pestaña **API** → *Crear llave*. Cópiala apenas aparezca: **solo se muestra una vez**.

Con eso ya puedes enviar:

```bash
curl -X POST https://<tu-dominio>/api/v1/mensajes \
  -H "Authorization: Bearer dl_live_TU_LLAVE" \
  -H "Content-Type: application/json" \
  -d '{
    "telefono": "3001234567",
    "plantilla": "recordatorio_cita",
    "parametros": ["Juan", "viernes 5:00 p. m."]
  }'
```

Respuesta (`201 Created`):

```json
{
  "id": 1532,
  "telefono": "573001234567",
  "plantilla": "recordatorio_cita",
  "estado": "enviado",
  "error": null,
  "wa_message_id": "wamid.HBgMNTczMDAxMjM0NTY3FQIAERgS...",
  "referencia_externa": null,
  "creado_en": "2026-12-03T14:05:12Z"
}
```

Guarda el `id`. Con él puedes preguntar después si el mensaje se entregó o se leyó (`GET /api/v1/mensajes/1532`).

## 2. Autenticación

Todas las peticiones llevan la llave en el header `Authorization` con el esquema `Bearer`:

```
Authorization: Bearer dl_live_9xA2...
```

- Las llaves empiezan por `dl_live_` y tienen 51 caracteres.
- Cada llave pertenece a **una cuenta**. Todo lo que hagas con ella (envíos, consultas, cobro) queda en esa cuenta.
- La llave **no vence**, pero se puede **revocar** en cualquier momento desde la pestaña API. Una llave revocada deja de funcionar de inmediato y responde `401 llave_invalida`.
- Daemon Leads no guarda la llave en texto plano, solo una huella (SHA-256). Si la pierdes no hay forma de recuperarla: revócala y crea otra.
- Cada cuenta puede tener hasta **20 llaves activas**. Lo recomendado es usar una por sistema conectado, así puedes revocar una sin afectar a las demás.

> ⚠️ La API está pensada para usarse **desde un servidor**, no desde el navegador ni desde una app móvil. Si pones la llave en JavaScript del navegador o dentro de una app, cualquiera puede sacarla y enviar mensajes a tu nombre. Por eso la API no habilita CORS.

## 3. Conceptos

### Plantillas y parámetros
Una plantilla es un mensaje que Meta aprobó antes, con variables numeradas. Por ejemplo:

> Hola {{1}}, te recordamos tu cita el {{2}} en Barbería El Corte. Responde SÍ para confirmar.

En la API, `parametros` es una lista **en orden**: el primer elemento reemplaza `{{1}}`, el segundo `{{2}}`, y así sucesivamente. Hay que enviar **exactamente** la cantidad de variables que tiene la plantilla, y ninguna puede ir vacía. `GET /api/v1/plantillas` te dice cuántas tiene cada una.

### Teléfonos
- Puedes enviar el número con o sin espacios, guiones o `+`. Se quitan todos los caracteres que no sean dígitos.
- Si el número **no empieza por 57**, se le agrega el indicativo de Colombia: `3001234567` → `573001234567`.
- Debe tener al menos 10 dígitos.
- La respuesta siempre devuelve el teléfono ya normalizado.

> Por ahora la API solo envía a **números de Colombia**. Ver [limitaciones](#16-limitaciones-conocidas-y-siguientes-pasos).

### Estados de un mensaje

| Estado | Qué significa |
|---|---|
| `enviado` | WhatsApp aceptó el mensaje. Desde aquí cuenta como enviado (y se cobra, si aplica). |
| `entregado` | Llegó al teléfono del destinatario. |
| `leido` | El destinatario lo abrió. Solo aparece si tiene activada la confirmación de lectura. |
| `fallido` | WhatsApp lo rechazó o no pudo entregarlo. El campo `error` dice por qué. **No se cobra**, y si ya se había cobrado se devuelve automáticamente. |

El estado solo avanza (`enviado → entregado → leido`), nunca retrocede, salvo `fallido`, que puede llegar en cualquier momento. Puede pasar que veas un instante el estado `enviando` mientras el mensaje sale.

### Cobro
Cada mensaje que WhatsApp acepta se cobra a la cuenta dueña de la llave, igual que si saliera en una campaña desde el panel: se descuenta de los **créditos** o de la cuota del **plan mensual**. Si WhatsApp lo rechaza, no se cobra. Si después lo marca como fallido, el cobro se devuelve solo.

## 4. Endpoints

| Método | Ruta | Para qué |
|---|---|---|
| `POST` | `/api/v1/mensajes` | Enviar una plantilla a un número |
| `GET` | `/api/v1/mensajes/{id}` | Consultar el estado de un mensaje |
| `GET` | `/api/v1/plantillas` | Ver las plantillas aprobadas de tu cuenta |

### 4.1 `POST /api/v1/mensajes`: enviar una plantilla

**Cuerpo de la petición**

| Campo | Tipo | Requerido | Descripción |
|---|---|---|---|
| `telefono` | string | **Sí** | Número del destinatario. Ver [Teléfonos](#teléfonos). |
| `plantilla` | string | **Sí** | Nombre exacto de la plantilla aprobada, por ejemplo `recordatorio_cita`. |
| `parametros` | string[] | Según la plantilla | Valores de `{{1}}`, `{{2}}`… en orden. Ninguno puede ir vacío. Si la plantilla no tiene variables, omítelo o envía `[]`. |
| `idioma` | string | No | Código de idioma de la plantilla (`es`, `es_CO`, `en_US`…). Por defecto se usa el idioma con que se registró la plantilla, o `es`. |
| `encabezado` | object | Solo si la plantilla tiene encabezado de imagen o video | `{ "tipo": "image" \| "video", "url": "https://..." }`. Ver más abajo. |
| `referencia_externa` | string | No (recomendado) | Tu propio identificador, por ejemplo `cita-8812`, de hasta 120 caracteres. Evita envíos duplicados. Ver [Idempotencia](#7-idempotencia-y-reintentos). |
| `categoria` | string | Casi nunca | `MARKETING`, `UTILITY` o `AUTHENTICATION`. Solo hace falta si la plantilla **no** se solicitó desde el panel de Daemon Leads, para poder calcular el costo. |
| `boton_url` | string | Plantillas con botón de URL dinámica | Valor de la variable del botón. Las plantillas de `AUTHENTICATION` siempre traen el botón "Copiar código": si no lo envías, se usa el primer parámetro (el código). |
| `numero_id` | integer | No | Para cuentas con varios números: el id del número desde el que sale el mensaje. Por defecto, el número activo de la cuenta. |

**Encabezado con imagen o video**
- La URL debe ser **pública** y usar **https**. No se aceptan redirecciones ni direcciones de redes internas.
- Imagen: JPG o PNG, de hasta 5 MB.
- Video: MP4. Se convierte automáticamente a un formato que se ve bien en Android y debe quedar en 16 MB o menos.
- La misma URL se reutiliza durante 12 horas sin volver a subirla. Si cambias la imagen, cambia también la URL (por ejemplo, agregando `?v=2`).

**Respuestas**

| Código | Cuándo | Cuerpo |
|---|---|---|
| `201 Created` | WhatsApp aceptó el mensaje | Objeto [Mensaje](#objeto-mensaje) con `estado: "enviado"` |
| `200 OK` | Ya existía un envío con esa `referencia_externa` para esta llave | El mensaje original y `"duplicado": true`. **No se envió otra vez.** |
| `422` con `id` | WhatsApp **rechazó** el mensaje (plantilla inexistente, parámetros que no coinciden, número inválido…) | Objeto Mensaje con `estado: "fallido"` y el motivo en `error`. No se cobra. |
| `4xx` con `error` y `mensaje` | La petición no se pudo procesar (validación, saldo, llave…) | Ver [Errores](#5-errores). No se envió nada. |

**Ejemplo con encabezado e idempotencia**

```bash
curl -X POST https://<tu-dominio>/api/v1/mensajes \
  -H "Authorization: Bearer $DAEMON_LEADS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "telefono": "+57 300 123 4567",
    "plantilla": "promo_corte_navidad",
    "parametros": ["Juan"],
    "encabezado": { "tipo": "image", "url": "https://mibarberia.com/promo-navidad.jpg" },
    "referencia_externa": "promo-nav-2026-cliente-551"
  }'
```

### 4.2 `GET /api/v1/mensajes/{id}`: consultar estado

Devuelve el estado actual de un mensaje enviado con **cualquier llave de tu misma cuenta**. Si el `id` es de otra cuenta, responde `404`.

```bash
curl https://<tu-dominio>/api/v1/mensajes/1532 \
  -H "Authorization: Bearer $DAEMON_LEADS_API_KEY"
```

```json
{
  "id": 1532,
  "telefono": "573001234567",
  "plantilla": "recordatorio_cita",
  "estado": "leido",
  "error": null,
  "wa_message_id": "wamid.HBgMNTcz...",
  "referencia_externa": "cita-8812",
  "creado_en": "2026-12-03T14:05:12Z"
}
```

> Los estados los informa WhatsApp, normalmente en segundos o minutos. No consultes más de una vez cada 30 segundos por mensaje, y deja de consultar cuando el estado sea `leido` o `fallido`.

#### Objeto Mensaje

| Campo | Tipo | Descripción |
|---|---|---|
| `id` | integer | Identificador del mensaje en Daemon Leads. |
| `telefono` | string | Teléfono normalizado (con indicativo, sin `+`). |
| `plantilla` | string | Nombre de la plantilla enviada. |
| `estado` | string | `enviado`, `entregado`, `leido` o `fallido` (puede aparecer `enviando` un instante). |
| `error` | string \| null | Motivo del fallo, tal como lo reporta WhatsApp. |
| `wa_message_id` | string \| null | Id del mensaje en WhatsApp. Sirve para soporte. |
| `referencia_externa` | string \| null | La referencia que enviaste. |
| `creado_en` | string | Fecha y hora en UTC (ISO 8601). |

### 4.3 `GET /api/v1/plantillas`: plantillas disponibles

Lista las plantillas **aprobadas** de la cuenta y cuántas variables necesita cada una.

```json
{
  "plantillas": [
    {
      "nombre": "recordatorio_cita",
      "idioma": "es",
      "categoria": "UTILITY",
      "encabezado": null,
      "variables": 2,
      "texto": "Hola {{1}}, te recordamos tu cita el {{2}} en Barbería El Corte."
    }
  ]
}
```

`encabezado` vale `null`, `"text"`, `"image"`, `"video"` o `"document"`. Si es `image` o `video`, el envío debe incluir el campo `encabezado` con la URL.

## 5. Errores

Cuando la petición no se puede procesar, la respuesta trae un código fijo (`error`, pensado para tu programa) y un texto en español (`mensaje`, pensado para personas):

```json
{ "error": "creditos_insuficientes", "mensaje": "No te alcanzan los créditos: este mensaje cuesta 50 y tienes 10.", "costo": 50, "saldo": 10 }
```

Programa tu lógica con el campo `error`. El `mensaje` puede cambiar de redacción.

| HTTP | `error` | Qué pasó | Qué hacer |
|---|---|---|---|
| 400 | `telefono_invalido` | Falta el teléfono o tiene menos de 10 dígitos. | Corrige el número. |
| 400 | `falta_plantilla` | No enviaste `plantilla`. | Agrégala. |
| 400 | `parametros_invalidos` | `parametros` no es una lista. | Envía un arreglo de textos. |
| 400 | `parametro_vacio` | Algún parámetro está vacío. | Llena todos los valores. |
| 400 | `encabezado_invalido` | El `encabezado` no tiene `tipo` (`image`/`video`) o `url`. | Corrige el objeto. |
| 401 | `no_autenticado` | Falta el header `Authorization: Bearer ...`. | Envía la llave. |
| 401 | `llave_invalida` | La llave no existe o fue revocada. | Crea una llave nueva. |
| 402 | `creditos_insuficientes` | La cuenta no tiene créditos para este mensaje. Trae `costo` y `saldo`. | Recarga créditos. **No reintentes en bucle.** |
| 404 | `numero_no_encontrado` | El `numero_id` no es de tu cuenta. | Usa uno válido u omítelo. |
| 404 | `no_encontrado` | El mensaje no existe o es de otra cuenta. | Revisa el `id`. |
| 404 | `ruta_no_encontrada` | La ruta no existe en la v1. | Revisa la URL. |
| 409 | `whatsapp_no_conectado` | La cuenta aún no tiene un número de WhatsApp. | Pide que te asignen uno. |
| 409 | `cuota_insuficiente` | El plan mensual ya gastó sus mensajes. | Espera el nuevo ciclo o recarga. |
| 422 | `falta_categoria` | La plantilla no está registrada en tu cuenta y no enviaste `categoria`. | Envía `categoria` o solicita la plantilla desde el panel. |
| 422 | `encabezado_invalido` | No se pudo usar la URL del encabezado (no es https, no es pública, formato o tamaño no válido, no se pudo descargar). | Revisa la URL y el archivo. |
| 422 | *(respuesta con `id`)* | **WhatsApp rechazó el mensaje.** El motivo está en `error`. | Ver [errores comunes de WhatsApp](#15-solución-de-problemas). |
| 429 | `demasiadas_solicitudes` | Superaste el límite por minuto. | Espera lo que indica `Retry-After`. |
| 5xx | — | Error del servidor. | Reintenta con espera creciente y **la misma** `referencia_externa`. |

## 6. Límites de uso

- **60 peticiones por minuto por llave**, contando todos los endpoints. El valor se puede subir por cuenta si hace falta.
- Cada respuesta trae los headers estándar `RateLimit-Limit`, `RateLimit-Remaining` y `RateLimit-Reset` (segundos que faltan para que se reinicie la ventana).
- Si recibes `429`, espera los segundos que indica `Retry-After` antes de volver a intentar.
- Para envíos grandes (cientos de mensajes a la vez), es mejor una **campaña** desde el panel. La API está pensada para mensajes uno a uno disparados por eventos (una cita nueva, un pedido, un recordatorio).
- WhatsApp también tiene sus propios límites según la calidad y el nivel del número. Si los superas, verás mensajes `fallido`.

## 7. Idempotencia y reintentos

Las redes fallan: puede que tu sistema envíe la petición y no reciba la respuesta. Si reintentas sin más, el cliente puede recibir **dos** mensajes, y se cobran dos.

Para evitarlo, envía siempre una `referencia_externa` única por mensaje lógico. Por ejemplo `cita-8812-recordatorio-24h`.

- Si llega otra petición con la **misma referencia y la misma llave**, no se envía nada nuevo. Responde `200` con el mensaje original y `"duplicado": true`.
- La referencia es única **por llave y para siempre**. Si de verdad quieres mandar otra vez el mismo mensaje, usa una referencia distinta (por ejemplo, agrega `-reenvio-1`).
- Política de reintentos recomendada:
  - **5xx o error de red:** reintenta hasta 3 veces, esperando 2 s, 10 s y 30 s, con la misma referencia.
  - **429:** espera `Retry-After` y reintenta.
  - **400, 401, 402, 404, 409 y 422:** **no** reintentes. Corrige primero la causa.

## 8. Ejemplos por lenguaje

En todos los ejemplos la llave se lee de una variable de entorno (`DAEMON_LEADS_API_KEY`). No la escribas en el código.

### Node.js (18 o superior, sin librerías)

```js
const BASE = 'https://<tu-dominio>/api/v1';
const KEY = process.env.DAEMON_LEADS_API_KEY;

async function enviarPlantilla({ telefono, plantilla, parametros, referencia }) {
  const res = await fetch(`${BASE}/mensajes`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ telefono, plantilla, parametros, referencia_externa: referencia }),
  });
  const data = await res.json();
  if (res.ok) return data;                       // 201 enviado o 200 duplicado
  if (data.id) throw new Error(`WhatsApp rechazó el mensaje: ${data.error}`);
  throw new Error(`${data.error}: ${data.mensaje}`);
}

async function consultarEstado(id) {
  const res = await fetch(`${BASE}/mensajes/${id}`, { headers: { Authorization: `Bearer ${KEY}` } });
  return res.json();
}
```

### PHP (cURL)

```php
<?php
function enviarPlantilla(string $telefono, string $plantilla, array $parametros, ?string $referencia = null): array {
    $ch = curl_init('https://<tu-dominio>/api/v1/mensajes');
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 30,
        CURLOPT_HTTPHEADER => [
            'Authorization: Bearer ' . getenv('DAEMON_LEADS_API_KEY'),
            'Content-Type: application/json',
        ],
        CURLOPT_POSTFIELDS => json_encode([
            'telefono' => $telefono,
            'plantilla' => $plantilla,
            'parametros' => $parametros,
            'referencia_externa' => $referencia,
        ]),
    ]);
    $cuerpo = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    $data = json_decode($cuerpo, true);
    if ($status >= 400) {
        throw new RuntimeException(($data['error'] ?? 'error') . ': ' . ($data['mensaje'] ?? $data['error'] ?? ''));
    }
    return $data;
}

$msg = enviarPlantilla('3001234567', 'recordatorio_cita', ['Juan', 'viernes 5:00 p. m.'], 'cita-8812');
echo $msg['id'];
```

### Python (requests)

```python
import os, requests

BASE = "https://<tu-dominio>/api/v1"
HEADERS = {"Authorization": f"Bearer {os.environ['DAEMON_LEADS_API_KEY']}"}

def enviar_plantilla(telefono, plantilla, parametros, referencia=None):
    r = requests.post(f"{BASE}/mensajes", headers=HEADERS, timeout=30, json={
        "telefono": telefono,
        "plantilla": plantilla,
        "parametros": parametros,
        "referencia_externa": referencia,
    })
    data = r.json()
    if r.status_code >= 400:
        raise RuntimeError(f"{data.get('error')}: {data.get('mensaje') or data.get('error')}")
    return data

def consultar_estado(mensaje_id):
    return requests.get(f"{BASE}/mensajes/{mensaje_id}", headers=HEADERS, timeout=30).json()
```

## 9. Receta: recordatorios de cita de una barbería

**Objetivo:** que cada cliente reciba un WhatsApp el día anterior a su cita.

1. **Plantilla.** Solicita en el panel una plantilla de categoría *Utilidad*, por ejemplo `recordatorio_cita`: «Hola {{1}}, te recordamos tu cita mañana {{2}} a las {{3}} en Barbería El Corte. Si no puedes asistir, respóndenos este mensaje.» Espera a que quede *Lista para enviar*.
2. **Llave.** Créala en la pestaña API y guárdala en el `.env` del servidor de la barbería como `DAEMON_LEADS_API_KEY`.
3. **Tarea programada.** Corre una vez al día, por ejemplo a las 9:00 a. m., con cron o con el programador de tu framework:

```js
// recordatorios.js: ejecutar a diario (cron: 0 9 * * *)
const citas = await db.citas.findMany({ where: { fecha: manana(), recordatorioId: null } });

for (const cita of citas) {
  try {
    const msg = await enviarPlantilla({
      telefono: cita.cliente.telefono,
      plantilla: 'recordatorio_cita',
      parametros: [cita.cliente.nombre, formatoFecha(cita.fecha), formatoHora(cita.hora)],
      referencia: `cita-${cita.id}-recordatorio`,  // evita duplicados si la tarea se repite
    });
    await db.citas.update({ where: { id: cita.id }, data: { recordatorioId: msg.id } });
  } catch (err) {
    console.error(`Cita ${cita.id}: ${err.message}`);  // p. ej. creditos_insuficientes: avisar al dueño
  }
}
```

4. **(Opcional) Seguimiento.** Más tarde, consulta `GET /mensajes/{recordatorioId}` para marcar en tu sistema qué recordatorios se entregaron o fallaron. Por ejemplo, para llamar a quienes tienen el número mal.

Las respuestas de los clientes («sí voy», «no puedo») llegan a la pestaña **Webhook → Conversaciones** del panel de Daemon Leads.

## 10. Buenas prácticas y seguridad

- **Una llave por sistema.** Así puedes revocar una sin tumbar las demás, y el historial muestra de qué sistema vino cada envío.
- **Nunca en el navegador ni en una app móvil.** Siempre desde tu servidor.
- **Guarda la llave en variables de entorno o en un gestor de secretos,** no en el repositorio. Si se filtra, revócala de inmediato y crea otra.
- **Usa siempre `referencia_externa`.**
- **Valida los datos antes de enviar:** nombre no vacío y teléfono con 10 dígitos. Cada rechazo de WhatsApp afecta la calidad de tu número.
- **Respeta a tus clientes:** envía solo a quienes aceptaron recibir mensajes, y usa plantillas de *Marketing* solo para promociones. WhatsApp puede bajar la calidad del número o bloquearlo si muchos usuarios reportan spam.
- **Usa un timeout de 30 segundos.** Los envíos con video pueden tardar más, porque el video se convierte antes de subirse.

---

# Parte B: guía interna de Code Repair Tech

## 11. Los tres usos de la API y cómo se cobran

El cobro **sigue a la cuenta dueña de la llave**, con la misma regla de las campañas. No hay tarifa aparte para la API.

| Caso | Ejemplo | Dueño de la llave | ¿Quién la crea? | Cobro |
|---|---|---|---|---|
| **1. Interna** | Apps propias de Code Repair Tech: el agente, una web de CRT, automatizaciones internas | Cuenta admin (Code Repair Tech) | Admin, eligiendo «Code Repair Tech: interna» | **No se cobra** |
| **2. Sistema hecho para un cliente** | La agenda que CRT le desarrolló a la barbería | La cuenta del cliente (gestionada o independiente) | Admin, eligiendo la cuenta del cliente | **Empresa gestionada:** suma a su factura mensual por mensaje (`tarifa_por_mensaje`). **Independiente:** descuenta créditos o plan. |
| **3. API externa para empresas** | Una empresa integra su propio CRM o tienda | La cuenta de la empresa (independiente) | La empresa misma, desde su pestaña API | Créditos o plan |

En la tabla de llaves, el admin ve una columna *Cuenta* con el tipo: `interna`, `factura` o `créditos/plan`.

## 12. Cómo poner en marcha cada caso

### Caso 1: app interna de Code Repair Tech
1. Panel (con la cuenta admin) → **API** → nombre de la llave (por ejemplo «Web coderepair.site») → cuenta **«Code Repair Tech: interna»** → *Crear llave*.
2. Copia la llave al `.env` de esa app: `DAEMON_LEADS_API_KEY=dl_live_...` y `DAEMON_LEADS_URL=https://<tu-dominio>`.
3. La plantilla debe existir en Meta en el WABA del número activo de la cuenta admin. Si el número no es el activo, envía `numero_id`; los ids están en la pestaña Webhook → números.
4. Las plantillas de la cuenta admin no pasan por `plantillas_solicitudes`, así que `GET /plantillas` puede devolver una lista vacía. No es un problema: la cuenta interna no necesita categoría porque no se cobra.

### Caso 2: sistema que le construimos a un cliente
1. El cliente debe existir:
   - **Empresa gestionada** (sin login): pestaña *Empresas* → crearla y asignarle un número del pool.
   - **Independiente**: se registra sola y el admin le asigna número.
2. La plantilla debe estar **a nombre de esa cuenta**. El cliente (o el admin) la solicita en *Plantillas*, el admin la crea en Meta y la marca como *Lista para enviar*. Así la API conoce su categoría y la puede cobrar bien.
3. Panel admin → **API** → eliges la cuenta del cliente → *Crear llave* → la guardas en el `.env` del sistema que desarrollamos.
4. Si el cliente es independiente, verifica que tenga créditos o un plan activo. Si no, la API responde `402` o `409`.

### Caso 3: una empresa externa integra su sistema
1. La empresa se registra en Daemon Leads, le asignamos número y aprueba sus plantillas (el mismo flujo de siempre).
2. Ella misma va a la pestaña **API**, crea su llave y la usa siguiendo la documentación pública: `https://<tu-dominio>/api-docs.html`. Ese es el link que se le comparte.
3. Paga con sus créditos o su plan, como sus campañas.

## 13. Cómo funciona por dentro

**Archivos**

| Archivo | Qué tiene |
|---|---|
| `api.js` | El router `/api/v1`: autenticación por llave, límite por llave, los tres endpoints, la descarga y subida del encabezado, y `crearLlave()` / `hashToken()`. |
| `server.js` | Excluye `/api/v1/` de la sesión (`esRutaPublica`) y del limitador general. Monta el router y expone los endpoints del panel `GET/POST/DELETE /api/llaves`. |
| `campanas.js` | `decidirCobro()` y `cobrarEnvio()`: la regla de cobro, compartida con las campañas. |
| `db.js` | La tabla `api_llaves` y las columnas nuevas en `campanas` y `envios`. Las migraciones se aplican solas al arrancar. |
| `public/index.html`, `app.js`, `style.css` | La pestaña API (llaves, modal de la llave nueva, ejemplos) y la etiqueta «API» en el historial. |
| `public/api-docs.html` | La documentación pública. |

**Modelo de datos**
- `api_llaves(id, cliente_id, nombre, prefijo, hash, creada_por_cliente_id, ultimo_uso_en, revocada_en, creado_en)`.
  - `hash` es el SHA-256 del token, con índice único.
  - `prefijo` son los primeros 14 caracteres, para reconocer la llave en la tabla.
  - Revocar es *soft delete*: solo se llena `revocada_en`.
- `campanas.origen` (`'panel'`/`'api'`), `campanas.api_llave_id` y `campanas.fecha_api` (YYYY-MM-DD, hora de Bogotá).
- `envios.api_llave_id` y `envios.referencia_externa`, con un índice único parcial `(api_llave_id, referencia_externa)`.

**Por qué los envíos de la API son «campañas»**
Cada envío es una fila de `envios`, colgada de una campaña `origen='api'`. Hay **una campaña por llave, plantilla y día**, y además por tipo de encabezado y canal de cobro. Así reutilizamos sin código nuevo:
- el webhook de Meta, que actualiza `envios.estado` por `wa_message_id`;
- `reembolsarEnvio()`, que devuelve lo cobrado cuando un mensaje pasa a fallido (lee `canal_cobro` y `categoria_plantilla` de la campaña);
- la facturación de empresas gestionadas (cuenta los `envios` no fallidos);
- el historial, sus PDF y los ledgers de créditos y plan (una fila por campaña con `acumular: true`).

**Flujo de `POST /mensajes`**
1. `autenticarLlave` calcula el SHA-256 del token, busca la llave no revocada, carga el cliente y actualiza `ultimo_uso_en`.
2. Limitador por llave: 60 por minuto, configurable con `API_LIMITE_POR_MINUTO`.
3. Valida el cuerpo y normaliza el teléfono.
4. Si viene `referencia_externa` y ya existe, devuelve `200 duplicado`.
5. Elige el número: `numero_id` del pool del cliente o el número activo.
6. Busca la plantilla en `plantillas_solicitudes` para saber su idioma y categoría.
7. Si es un cliente independiente, revisa el saldo con la misma regla de `POST /api/campanas` (`402` o `409`).
8. Si hay encabezado, valida la URL (https, IP pública, sin redirecciones) → la descarga → la convierte si es video (ffmpeg) → `subirMedia`. Guarda el resultado 12 h en caché de memoria.
9. Busca o crea la campaña API del día.
10. **Reserva la fila** en `envios` con estado `enviando` antes de llamar a Meta. Si llegan dos peticiones simultáneas con la misma referencia, el índice único frena a la segunda.
11. `sendTemplate()` → actualiza la fila a `enviado` o `fallido` → si Meta aceptó, `cobrarEnvio()` y suma a `creditos_consumidos` / `plan_medios_consumidos`.

**Seguridad**
- El token tiene 32 bytes aleatorios (`crypto.randomBytes`) y solo se guarda su hash.
- Aislamiento: un mensaje solo se consulta si la campaña es del mismo cliente que la llave.
- Un cliente no admin no puede crear llaves para otro: `resolverClienteObjetivo` responde `403`.
- Protección SSRF en la descarga del encabezado: solo https, DNS resuelto a IP pública, sin redirecciones, límite de tamaño y timeout de 20 s.

## 14. Despliegue y operación

**Publicar en el VPS**
```bash
cd /ruta/del/proyecto && git pull
pm2 restart whatsapp-broadcast --update-env
```
- No hay pasos de build. Las tablas y columnas nuevas se crean solas al arrancar (`agregarColumnaSiFalta`).
- Nginx no necesita cambios: `/api/v1` pasa por el mismo proxy.
- El VPS debe tener **ffmpeg** para encabezados de video (ver la memoria del proyecto). Sin ffmpeg el video se envía igual, pero puede verse dañado en Android.

**Variables de entorno (opcionales)**

| Variable | Por defecto | Uso |
|---|---|---|
| `API_LIMITE_POR_MINUTO` | `60` | Peticiones por minuto permitidas a cada llave. |
| `FACTURA_TIMEZONE` | `America/Bogota` | Zona horaria con la que se agrupa la campaña API del día. |
| `WHATSAPP_API_VERSION` | `v20.0` | Versión de la Graph API de Meta. |

**Monitoreo**
- **Uso por llave:** la columna «Último uso» de la pestaña API.
- **Envíos:** pestaña *Historial*, en las campañas con la etiqueta **API**. El detalle muestra cada número y su estado.
- **Cobros:** en los ledgers `creditos_movimientos` / `plan_consumos`, con el motivo `API "<nombre de la llave>": plantilla "<nombre>"`.
- **Logs:** `pm2 logs whatsapp-broadcast`. La API escribe con el prefijo `[api]`.

**Prueba rápida en producción** (con una llave interna, a tu propio número):
```bash
curl -s -X POST https://<tu-dominio>/api/v1/mensajes \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"telefono":"TU_NUMERO","plantilla":"hello_world","idioma":"en_US"}'
```

## 15. Solución de problemas

| Síntoma | Causa probable | Solución |
|---|---|---|
| `401 llave_invalida` | Llave mal copiada (espacios, cortada) o revocada. | Verifica la variable de entorno o crea otra llave. |
| `422` con `error: "... (código 132001)"` | La plantilla no existe en el WABA de ese número **con ese idioma**. | Revisa el nombre exacto y el `idioma` (`es` no es lo mismo que `es_CO`), y que la plantilla esté en el WABA del número que envía. |
| `422` … `código 132000` | La cantidad de parámetros no coincide con la plantilla. | Mira `variables` en `GET /plantillas`. |
| `422` … `código 132012` | El formato de un parámetro no coincide (por ejemplo, falta el encabezado de imagen). | Envía `encabezado` si la plantilla lo tiene. |
| `422` … `código 131030` / `Teléfono inválido` | Número mal formado o no permitido. | Revisa el número; recuerda que hoy solo se aceptan números de Colombia. |
| Pasa a `fallido` con `código 131026` | El número no tiene WhatsApp, o el usuario no aceptó los términos nuevos. | Confirma el número con el cliente. El cobro se devuelve solo. |
| Pasa a `fallido` con `código 131049` | Meta limitó los mensajes de marketing a ese usuario («ecosistema saludable»). | Intenta otro día o usa una plantilla de utilidad si aplica. |
| Se queda en `enviado` y nunca pasa a `entregado` | El webhook de Meta no está configurado o el teléfono está apagado. | Revisa la pestaña Webhook → URL de callback y suscripción a `messages`. |
| `402 creditos_insuficientes` | Sin saldo. | Cargar créditos desde *Empresas → independientes*. |
| `409 whatsapp_no_conectado` | La cuenta no tiene número asignado. | Asignarlo desde *Empresas*. |
| `422 falta_categoria` | La plantilla no se pidió por el panel para esa cuenta. | Crear la solicitud en *Plantillas* o enviar `categoria`. |
| `422 encabezado_invalido` | URL http, privada, con redirección, archivo muy grande o de otro tipo. | Usa una URL https directa al archivo JPG, PNG o MP4. |

## 16. Limitaciones conocidas y siguientes pasos

- **Solo números de Colombia.** `normalizePhone` antepone `57` a todo número que no empiece por 57, también en las campañas. Para otros países habría que exigir el formato E.164 con `+`.
- **Solo plantillas.** No hay texto libre (la ventana de 24 h) ni envío masivo en una sola llamada.
- **Sin webhooks salientes.** El sistema externo tiene que consultar el estado. Siguiente paso posible: una URL de callback por llave, firmada con HMAC, que avise cambios de estado y respuestas del cliente.
- **Encabezados:** solo imagen y video por URL. Por ahora no hay documento ni encabezado de texto con variable.
- Si el servidor se reinicia justo en medio de un envío, la fila puede quedarse en `enviando`.
- La caché de media es en memoria y se pierde al reiniciar. Lo único que pasa es que el archivo se vuelve a subir.

## 17. Historial de cambios

| Fecha | Versión | Cambio |
|---|---|---|
| 2026-12-02 | v1 | Primera versión: llaves por cuenta, `POST /mensajes`, `GET /mensajes/{id}`, `GET /plantillas`, idempotencia, encabezado por URL y límite por llave. |
| 2026-12-04 | — | Pestaña **Send (beta)** con Direct Send de Meta, solo desde el panel (ver §18). La API pública v1 no cambia. |

## 18. Send (beta): Direct Send de Meta

**Qué es.** [Direct Send](https://developers.facebook.com/documentation/business-messaging/whatsapp/direct-send) permite mandar mensajes *utility* y *authentication* (alfa) **sin crear plantillas**. Se manda un `text` o `interactive` normal a `POST /{phone_number_id}/messages` con `"category": "utility" | "authentication"`. Meta empareja una plantilla existente o genera una nueva por su cuenta. Requisito: portafolio con límite de 100.000 mensajes o ilimitado. La WABA de Code Repair Tech ya es elegible.

**Quién lo ve.** El admin siempre. Un cliente independiente solo si el admin lo activa en *Empresas → Empresas independientes → Send (beta)* (`clientes.direct_send_habilitado`). Las empresas gestionadas no aplican porque no tienen login. Por ahora **no** está en `/api/v1`.

**Formatos soportados**

- Utility: solo texto; imagen y texto (el panel lo manda como un botón de respuesta, porque Meta no admite imagen sin botones); texto con 1 a 10 botones de respuesta; texto con un botón de enlace (`cta_url`).
- Encabezado (texto, imagen, video o PDF) y pie, opcionales en los dos formatos con botones.
- Authentication: texto (Meta detecta el código de 4 a 6 dígitos) o botón OTP (`copy_code`, `one_tap`, `zero_tap`).
- Opciones avanzadas: `direct_send_config.template_name` (solo utility) y `ttl_seconds` (utility 30–43200, authentication 30–900).
- Pendiente: botones mixtos (enlace + respuesta) y dos botones de enlace. Meta no publica la forma del payload para esos casos.

**Cobro.** Igual que campañas y API. El admin no paga. Al independiente se le descuenta con plan o créditos a tarifa UTILITY o AUTHENTICATION, solo si Meta aceptó el mensaje. Un PDF en el encabezado cuesta lo mismo que una imagen. Si el webhook después reporta `failed`, se reembolsa solo (`reembolsarEnvio`).

**Destinatarios y tandas** (`public/send-beta.js`)

- Los números salen de los contactos, las listas guardadas, un CSV/Excel (se guarda en Contactos) o escritos a mano (no se guardan).
- `POST /api/direct-send/enviar` acepta hasta 50 teléfonos. Las listas más grandes las parte el panel en tandas. La primera crea la campaña; las siguientes mandan `campana_id` y quedan en la misma, reutilizando el archivo ya subido.
- Con `campana_id`, los teléfonos que ya están en ese envío se omiten (`omitidos`), así que repetir una tanda no manda ni cobra dos veces. Responde 404 si el envío no es tuyo y 409 si cambió el mensaje, el número o la forma de cobro, o si la tanda anterior sigue saliendo.
- Las tandas dependen de la página abierta: el panel avisa antes de recargar, cerrar o salir de la sesión.
- Un envío en estado `enviando` no se cobra: se descuenta solo cuando Meta lo acepta.

**Por dentro**

- `directSend.js`: `validarDirectSend` (reglas y límites de Meta), `armarPayloadDirectSend` y el router `/api/direct-send` (`POST /enviar`, `GET /historial`, `GET /plantillas-generadas`).
- `whatsapp.js`: `sendDirect`, `listarPlantillasGeneradas` (`GET /{waba}/message_templates?source=AUTO_GENERATED`) y `explicarErrorDirectSend`.
- Cada envío crea una `campanas` con `origen = 'direct_send'`. El formulario completo se guarda en `parametros_json.direct_send`.
- Webhook: guarda `template_id` del estado en `envios.meta_template_id`. Traduce los códigos de Direct Send (135000 = descartado por *pacing*, 131064 / 139200 = frenado por mala clasificación). Solo registra en el log los errores asíncronos de `value.errors` (132021 = el nombre de plantilla ya existe fuera de Direct Send).
- Las respuestas a botones llegan como `type: "button"` (`button.text` / `button.payload`), que el webhook ya guardaba en el chat.

**Errores frecuentes:** `100` = cuenta no elegible o categoría inválida · `131009` = datos OTP inválidos · `131062` = authentication a un id de usuario en vez de teléfono · `131064` / `139200` = Meta frenó Direct Send por mensajes mal clasificados (no mandes marketing como utility).
