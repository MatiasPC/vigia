# Vigía — hub de salud y feedback pensado para agentes · Diseño

> Fecha: 2026-10-20 · Estado: borrador para aprobación
> "Vigía" es nombre provisorio (decisión mía; se cambia sin costo).
> Convención del documento: **[Decidido]** = lo dijo el desarrollador · **[Mi decisión]** = lo resolví yo y puede cambiarse · **[Builder]** = queda librado a quien construya.

---

## 1. Para qué existe

Matías lleva una software factory chica (Solvi) y solo hace sistemas web. Hoy:

- Se entera de que algo se rompió **cuando un cliente le escribe por WhatsApp**.
- El feedback (bugs, cambios, features) llega por WhatsApp. Lo procesa con un agente de código, con el mensaje abierto al lado, y le repregunta al cliente por WhatsApp mientras desarrolla. **Nada queda registrado**: no hay estado, las aclaraciones quedan en el chat y no se sabe qué está abierto.
- Revisa a mano las status pages de proveedores (Supabase, etc.).

Vigía es un backend chico que **junta errores, monitores y feedback con contexto rico** (proyecto, service, component) y lo expone para **agentes**:

- **Los agentes de código** (Claude Code u otros) integran un proyecto con un solo mensaje y registran el feedback mientras trabajan.
- **Un agente diario** (Grok, Claude u otro, todavía no existe) lee un resumen y le manda a Matías un informe accionable por mail.

El hub **no** genera el informe: solo prepara y expone los datos. **[Decidido]**

### El informe que tiene que poder salir de estos datos

> "Proyecto X: error en service `api/payments`, component `webhook-handler` (2 veces en 24h). Monitor Supabase: ok. Feedback high: bug en checkout. Acción: revisar el handler del webhook y el bug de checkout."

---

## 2. Objetivos, en orden de prioridad [Decidido]

1. **Ingesta de eventos con buen contexto** (service/component).
2. **Registro de feedback por el agente de código** (puede ser manual-asistido al principio).
3. **Endpoint de resumen rico** para el agente diario.
4. **Monitores externos simples** (aunque el chequeo sea poco frecuente).
5. **Notificaciones urgentes**, solo cuando 1–3 estén sólidos.

**Transversal e igual de importante que el hub — la integración trivial para un agente de código [Decidido].** En cualquier proyecto web, un mensaje tipo "integrá Vigía: <url>" tiene que alcanzar para que el agente instrumente el proyecto, deje datos útiles fluyendo y sepa crear y actualizar feedback. Un endpoint único más un token alcanzan para empezar a mandar eventos. Si integrar es engorroso, no se va a usar en todos los proyectos.

## 3. No-objetivos

- Reimplementar Sentry: nada de UI de issues, session replay, tracing ni búsqueda de logs. **[Decidido]**
- Dashboards para humanos. La UI puede no existir en el MVP. **[Decidido]**
- Generar el informe final dentro del hub. **[Decidido]**
- Multi-usuario o multi-tenant tipo SaaS: es el hub de una persona o factory. **[Mi decisión]**
- iOS. **[Decidido]**
- Que los clientes finales carguen feedback desde las apps: puede venir después. En el MVP el feedback entra por el agente de código. **[Mi decisión]**

## 4. Anti-objetivos: lo que lo haría fracasar aunque "funcione"

- **Integración engorrosa:** pasos manuales, config a mano por proyecto, docs que hay que leer.
- **Depender de un SaaS pago o con límites** (Sentry u otro). Tiene que ser gratis y open source. **[Decidido]**
- **Payloads de conteos sin contexto:** el agente tiene que poder decir "el problema está en el service X, component Y".
- **Filtrar datos personales** de los usuarios de los clientes al hub: adp tiene DNI, teléfonos y conversaciones (Ley 25.326), turnos-medicos tiene datos clínicos.
- **Que una caída del hub rompa o frene a las apps cliente:** reportar nunca tira excepción ni bloquea.
- **Ruido:** una tormenta de errores no puede tapar el resumen ni agotar las cuotas gratis.

## 5. Restricciones

- **Gratis para correr y open source** (licencia MIT, **[Mi decisión]**, igual que Cadence).
- **Liviano, fácil de correr local y de probar con curl.**
- **Sin dependencias de SaaS externos** en el camino crítico.
- **Apps cliente actuales:**
  - **adp**: Next.js 16 / React 19, en Vercel, con Supabase (sa-east-1), `pg_cron` y un webhook de WhatsApp.
  - **turnos-medicos**: Next.js 14, en Vercel, con Supabase, 4 Edge Functions (Deno: `whatsapp-webhook`, `whatsapp-reminders`, `calendar-sync`, `cancellation-emails`) y `pg_cron`. Ya tiene Sentry y un punto único de reporte, `web/lib/logError.ts`.
- **Lección de turnos-medicos (incidente 2026-10-13):** los crons con `pg_net` llenan `net._http_response` y contribuyeron a la caída por memoria. No conviene proponer heartbeats por `pg_net` de alta frecuencia.

## 6. Arquitectura [Mi decisión]

### Dónde corre

**Cloudflare Workers + D1 (SQLite) + Cron Triggers**, en TypeScript, con **Hono** como router.

- **Por qué:**
  - El plan gratis incluye crons frecuentes (necesarios para los monitores) y base de datos.
  - Se puede alojar un servidor MCP remoto en el mismo Worker.
  - Matías ya usa Cloudflare.
  - `wrangler dev` corre todo local, con D1 local y sin cuenta, para probar con curl.
- **Descartado:**
  - Vercel Hobby: los crons corren 1 vez por día y no admite uso comercial.
  - Supabase free: sirve, pero los monitores dependerían de `pg_cron` + `pg_net`, que es justo lo que dio problemas.
  - VPS: no es gratis.
- **Límites del plan gratis que condicionan el diseño (el builder debe verificarlos):**
  - ~10 ms de CPU por invocación. El I/O no cuenta, así que la agregación se hace en SQL y no en JS.
  - D1: ~100k filas escritas por día y ~5M leídas por día.
- **Portabilidad:** acceso a datos detrás de una capa chica, con SQL compatible con SQLite, para poder sumar después un runner Node + SQLite para quien quiera alojarlo por su cuenta. **No** se construye en el MVP.

### Piezas

```
apps cliente ──(token de ingesta)──► POST /api/v1/events, /api/v1/heartbeats/:name
agente de código ──(token de agente)──► MCP /mcp  ·  REST /api/v1/*  ·  GET /integrate.md
agente diario ──(token de agente)──► GET /api/v1/digest  ──► informe por mail a Matías
Cron Trigger (cada 5 min) ──► corre monitores vencidos · evalúa heartbeats · purga retención
```

### Autenticación: dos tipos de token [Mi decisión]

- **Token de agente** (uno, secreto del Worker `AGENT_TOKEN`).
  - Acceso total: leer todo, gestionar proyectos, tokens, catálogo, monitores y feedback.
  - Vive en la config del MCP o en el entorno de la máquina de Matías y del agente diario.
- **Token de ingesta** (uno por proyecto).
  - Lo crea el agente al integrar (`POST /api/v1/projects` lo devuelve **una sola vez**). Se guarda hasheado (SHA-256).
  - Solo permite mandar eventos y heartbeats **de ese proyecto**. El proyecto se deduce del token; si el payload trae `project`, se valida que coincida.
  - Vive en las variables de entorno de servidor de cada app.
  - **Por qué separados:** si se filtra el de un cliente, no se pueden leer los datos de los demás.
- **Sin autenticación:** `GET /integrate.md`, `GET /llms.txt`, `GET /api/v1/openapi.json`, `GET /snippets/*`, `GET /health`. No contienen secretos.

## 7. Modelo de datos

Base: el modelo sugerido en el pedido original. Lo marcado ➕ es agregado mío.

- **projects**: id, slug (único), name, description, url, repo_url ➕, created_at.
- **ingest_tokens** ➕: id, project_id, token_hash, label, created_at, last_used_at, revoked_at.
- **components** ➕ (catálogo): id, project_id, service, component, description, paths (json: archivos o carpetas), documented (bool), created_at, updated_at. Único por (project, service, component).
  - Lo registra el agente al integrar.
  - Si llega un evento con un service/component desconocido, se crea con `documented=false`. Nunca se rechaza el evento.
  - **Por qué:** el resumen puede decir "`whatsapp-send` (`lib/bot/whatsapp.ts`, envío a Meta)" en vez de un nombre suelto.
- **events**: id, project_id, service, component, type (`error` | `log`), severity (`info` | `warning` | `error` | `critical`), message, stack, ref ➕, fingerprint ➕, environment ➕, release ➕, metadata (json), occurred_at, received_at.
  - El `fingerprint` lo calcula el hub: hash de project + service + component + type + mensaje normalizado (sin números, UUIDs ni hex largos).
- **event_counters** ➕: fingerprint, bucket por hora, count.
  - Siempre se incrementa.
  - La fila completa de `events` se guarda solo hasta N por fingerprint por hora (umbral: **[Builder]**).
  - Los conteos del resumen salen de acá. Así una tormenta no agota D1 ni tapa el resumen.
- **monitors**: id, project_id (nullable = global), name, service, component (contexto), type (`http_check` | `status_page` | `heartbeat`), config (json), interval_seconds, enabled, last_status (`ok` | `degraded` | `down` | `unknown`), last_checked_at, last_change_at, consecutive_failures, created_at.
- **monitor_results**: id, monitor_id, status, latency_ms, details (texto o json truncado), checked_at.
  - En heartbeats se guarda solo cuando cambia el estado (**[Mi decisión]**: evita una escritura por ping).
- **feedback_items**: id, project_id, title, description, raw_message ➕, type (`bug` | `change` | `improvement` | `feature`), urgency (`low` | `medium` | `high` | `critical`), status, source (`whatsapp` | `email` | `meeting` | `agent` | `other`), reporter ➕, service, component, external_ref ➕, created_at, updated_at, closed_at.
  - `raw_message`: el mensaje original del cliente, **redactado** (ver "Privacidad del feedback" en 8.2). No va tal cual.
  - `reporter`: quién lo pidió del lado del cliente (ej. "admin ADP").
  - `external_ref`: commit, PR o rama.
  - **status** ➕ (**[Mi decisión]**): `new` → `in_progress` → `waiting_client` → `done` | `discarded`.
- **feedback_notes** ➕: id, feedback_id, kind (`note` | `question` | `answer` | `status_change`), body, author (`agent` | `human`), created_at.
  - **Por qué:** guarda el ida y vuelta de aclaraciones con el cliente, que hoy se pierde en WhatsApp.
- **Retención** (**[Mi decisión]**, valores ajustables): events 30 días, monitor_results 30 días, counters 90 días. Feedback no expira.

## 8. Contratos

Todo es JSON y está versionado bajo `/api/v1`.

- **Errores pensados para agentes:** `{"error":{"code":"invalid_field","field":"service","message":"service is required, e.g. 'api', 'bot', 'web'"}}`.
- **Identificadores:** la API y los identificadores van en inglés (**[Mi decisión]**: open source y agentes).

### 8.1 Ingesta (token de ingesta) — prioridad 1

`POST /api/v1/events` acepta un evento o un array de hasta 50. Responde `202 {accepted, ids}`. El contrato ya está implementado del lado cliente en adp (rama `feat/F4.2-observabilidad`, `lib/observability/logError.ts`):

```json
{
  "project": "adp",
  "service": "bot",
  "component": "whatsapp-send",
  "type": "error",
  "severity": "critical",
  "message": "Graph API 401 OAuthException code 190",
  "stack": "…opcional, ≤16 KB…",
  "ref": "a1b2c3d4",
  "environment": "production",
  "release": "<sha>",
  "occurred_at": "2026-10-20T16:09:42Z",
  "metadata": { "waMessageId": "…", "path": "/api/whatsapp/webhook" }
}
```

- **Obligatorios:** service, component, type, message. El resto es opcional y `occurred_at` toma por defecto el momento de recepción.
- **Límites [Mi decisión]:** message 1 KB, stack 16 KB, metadata 4 KB y plana, batch ≤ 50. Hay rate limit por token, con umbral **[Builder]**.
- **Red de seguridad de privacidad en el hub [Mi decisión]:** además de la redacción del cliente, el hub tapa emails y secuencias largas de dígitos en message, stack y metadata.

### 8.2 Feedback (token de agente) — prioridad 2

- `GET /api/v1/feedback?project=&status=&urgency=&type=`. Orden por defecto: urgencia descendente, después antigüedad.
- `POST /api/v1/feedback`, `PATCH /api/v1/feedback/:id` (status, urgency, type, service, component, external_ref…) y `POST /api/v1/feedback/:id/notes`.
- **Un cambio de status crea automáticamente una nota `status_change`.**
- `DELETE /api/v1/feedback/:id` borra el ítem y sus notas (purga).
- **Privacidad del feedback [Mi decisión]:** los mensajes de clientes traen datos de sus usuarios finales (pacientes, socios). Por eso:
  - **El agente de código redacta antes de escribir:** reemplaza nombres de pacientes o socios, DNI, teléfonos, mails y detalles clínicos por marcadores (`[paciente]`, `[dni]`…). Se conserva lo que hace falta para entender el pedido.
  - **Los nombres del staff del cliente se pueden guardar** (`reporter`, ej. "Romina, admin ADP"): son contactos de trabajo de Matías, no datos de usuarios finales.
  - **El hub aplica la misma red de seguridad que en eventos** (emails y secuencias largas de dígitos) a title, description, raw_message y notas.
  - **El digest no incluye `raw_message` ni notas completas** (solo `last_note`), porque puede terminar en un LLM de terceros.

### 8.3 Resumen para el agente diario (token de agente) — prioridad 3

`GET /api/v1/digest?since=24h&project=<slug opcional>&format=json|md`. **Es el contrato más importante para el agente.** Forma (los campos exactos son **[Builder]**, la información no):

```json
{
  "generated_at": "…", "window": { "since": "…", "until": "…", "hours": 24 },
  "legend": "Texto corto que explica cómo leer este payload",
  "overall": { "status": "critical|degraded|ok", "projects_needing_attention": ["adp"] },
  "projects": [{
    "slug": "adp", "name": "ADP CRM", "url": "https://adp-crm.vercel.app", "status": "critical",
    "errors": {
      "total_in_window": 7, "truncated": false,
      "groups": [{
        "fingerprint": "…", "service": "bot", "component": "whatsapp-send",
        "component_description": "Envío de mensajes a la Graph API de Meta",
        "component_paths": ["lib/bot/whatsapp.ts"],
        "severity_max": "critical", "count_in_window": 5, "count_prev_window": 0,
        "is_new": true, "first_seen": "…", "last_seen": "…",
        "message": "Graph API 401 OAuthException code 190",
        "sample": { "event_id": "…", "ref": "…", "release": "…", "environment": "production",
                    "metadata": { }, "stack_head": "primeras ~10 líneas" }
      }]
    },
    "monitors": [{
      "name": "API health", "type": "http_check", "service": "api", "component": "health",
      "status": "ok", "status_since": "…", "last_checked_at": "…", "detail": "…",
      "incidents_in_window": [{ "status": "down", "from": "…", "to": "…", "minutes": 12, "detail": "…" }]
    }],
    "feedback": {
      "open_count": 4,
      "items": [{ "id": "…", "title": "…", "type": "bug", "urgency": "high", "status": "in_progress",
                  "service": "web", "component": "checkout", "age_days": 2,
                  "last_activity_at": "…", "last_note": "…", "external_ref": null }],
      "closed_in_window": [ ]
    },
    "correlations": [{ "kind": "feedback_matches_error_group", "feedback_id": "…", "fingerprint": "…",
                       "reason": "mismo service/component" }]
  }],
  "global_monitors": [ ]
}
```

- **Agrupado por fingerprint** con conteo de la ventana actual y de la anterior (tendencia), y `is_new`.
- **Topes por proyecto:** ~10 grupos y ~15 ítems de feedback, priorizados por severidad o urgencia. Si se recorta, `truncated: true` con los totales, para que el agente sepa que hay más.
- **`correlations` son hechos, no conclusiones:** por ejemplo, un feedback abierto con el mismo service/component que un grupo de errores. Las conclusiones las saca el agente.
- **`format=md`:** el mismo contenido como markdown compacto, para agentes que consumen texto con menos tokens.
- **Consultas de detalle para que el agente repregunte:**
  - `GET /api/v1/events?project=&service=&component=&severity=&type=&since=&fingerprint=&ref=&limit=`
  - `GET /api/v1/events/:id` (stack completo)
  - `GET /api/v1/events/groups?project=&since=`

### 8.4 Monitores (token de agente) — prioridad 4

CRUD en `/api/v1/monitors`, más `POST /api/v1/monitors/:id/check` (correr ahora) y `GET /api/v1/monitors/:id/results`. Un único Cron Trigger cada 5 min corre los monitores vencidos según su `interval_seconds` (por defecto 10 min para http y 15 min para status pages; **[Mi decisión]**).

- **`http_check`** — config `{url, method, expected_status, timeout_ms, keyword?, json_status_path?}`.
  - Con `json_status_path: "status"` lee directamente el contrato de `/api/health` de adp (`ok` | `degraded` | `down`) y guarda el resumen de `checks` en `details`.
  - Un 503 o un timeout cuenta como `down`.
- **`status_page`** — formato Atlassian Statuspage (`/api/v2/summary.json`), que usan Supabase, Cloudflare, GitHub y otros.
  - Config `{url, components?: [nombres]}` para filtrar componentes (ej. la región de Supabase).
  - Mapea `none` / `minor` / `major` / `critical` a ok / degraded / down. Otros formatos quedan para después.
- **`heartbeat`** — `POST /api/v1/heartbeats/:name` (token de ingesta), con body opcional `{service, component, every_seconds, grace_seconds, status: "ok"|"fail", message}`.
  - **El primer ping crea el monitor solo.** Cero config manual.
  - Pasa a `down` si `ahora > último_ping + every + grace`.
- **Lo que no se cuenta como incidente:** bajar a `down` recién tras 2 fallas seguidas (**[Mi decisión]**, para no reportar parpadeos).

### 8.5 Notificaciones urgentes — prioridad 5, solo si 1–3 están sólidos

**[Decidido]**: aviso inmediato por **Telegram**.

- Un solo aviso por incidente, más otro cuando se resuelve.
- Disparan: un monitor que pasa a `down`, o un grupo de errores `critical` nuevo.
- Lo demás espera al informe diario.
- El detalle (bot token, chat id, dedupe) es **[Builder]**, dentro de esas reglas.

## 9. Kit de integración para agentes de código (transversal, prioridad igual al hub)

### 9.1 Puesta en marcha, una sola vez en la máquina de Matías

1. `wrangler deploy` del hub (o `wrangler dev` local) y cargar `AGENT_TOKEN` como secreto.
2. `claude mcp add --transport http vigia https://<hub>/mcp --header "Authorization: Bearer <AGENT_TOKEN>"`. Para otros agentes, la misma información va por URL más REST.

### 9.2 Integrar un proyecto: un solo mensaje

> "Integrá Vigía en este proyecto: https://<hub>/integrate.md"

**El hub sirve la guía** (`GET /integrate.md`, también como tool MCP `get_integration_guide`), con su propia URL ya interpolada. Así la guía nunca queda desfasada de la API. La guía le indica al agente de código:

1. **Qué tiene que lograr y la definición de terminado** (el paso 10).
2. **Qué necesita:** URL del hub y token de agente, por MCP o por la variable `VIGIA_AGENT_TOKEN`. Si faltan, que le pida a Matías **exactamente eso** y nada más.
3. **Explorar el código y armar el catálogo service/component:** service = capa (`web`, `api`, `bot`, `email`, `cron`, `edge`…); component = parte concreta, con descripción de una línea y paths. Crear el proyecto (slug, nombre, url, repo) y registrar el catálogo.
4. **Guardar el token de ingesta** en el env local (`VIGIA_URL`, `VIGIA_INGEST_TOKEN`; solo servidor, nunca `NEXT_PUBLIC_`).
   - **Todo lo local lo hace el agente solo.**
   - **Lo de producción lo prepara, pero no lo ejecuta por su cuenta [Mi decisión]:** variables en Vercel (`vercel env add`), secretos de Supabase para Edge Functions (`supabase secrets set`), `supabase functions deploy`, migraciones. Arma los comandos exactos, se los muestra a Matías y los corre recién cuando Matías da el OK en esa sesión (si el CLI está logueado). Si no, Matías los copia.
   - **Por qué:** son cambios en producción de clientes, y las reglas de ambos repos piden cuidado con prod.
   - **Lo único que le queda a Matías es dar ese OK.**
5. **Copiar el reporter** desde `GET /snippets/reporter.ts`:
   - Sin dependencias, solo `fetch`. Corre en Node, Edge y Deno.
   - Nunca tira excepción y no bloquea: en Next 15+ usa `after()`, en Next 14 `waitUntil` o `await` con timeout de 2 s.
   - Redacta datos personales.
   - Base: `logError` / `sendToHub` de adp.
6. **Engancharlo en los puntos naturales**, con una receta por stack servida en la guía:
   - **Next.js App Router:** `onRequestError` en `instrumentation.ts`, pantallas de error que reportan vía una ruta de servidor, `catch` de server actions y rutas API, `catch {}` silenciosos.
   - **Supabase Edge Functions (Deno).**
   - **Node genérico.**
   - **Regla de esperado vs. inesperado:** validaciones, permisos y reglas de negocio no se reportan. Ejemplo de referencia: `lib/observability/errores.ts` de adp.
7. **Monitores:**
   - Si no existe, crear un `/api/health` (contrato de adp) y registrar un `http_check` con `json_status_path`.
   - Registrar las status pages de los proveedores detectados (ej. dependencia `@supabase/*` → status de Supabase).
   - Heartbeat al final de cada job programado de la app.
   - **Para `pg_cron`: preferir exponer el estado de los jobs en `/api/health`** (como hizo adp con `health_cron_status()`) antes que pings por `pg_net`.
8. **Privacidad:** nada de datos personales ni contenido de mensajes en eventos.
9. **Dejar un bloque `## Vigía` en el `CLAUDE.md` / `AGENTS.md` del proyecto:** slug, catálogo resumido, cómo reportar desde código nuevo y **las reglas de feedback** (9.3). Así cualquier sesión futura lo sabe sin volver a leer la guía.
10. **Verificar a través del reporter de la propia app**, no con un atajo:
    - Levantar la app en dev y provocar un error real de prueba (ej. una ruta o un script de prueba que llame a `reportEvent`).
    - Consultarlo por la API y confirmar que llegó con service/component correctos.
    - `send_test_event` solo sirve para chequear la conexión con el hub y no cuenta como verificación.
    - Al final, reportarle a Matías qué quedó y qué falta, incluidos los comandos de producción pendientes.

**También en el repo:** una skill para Claude Code (`skills/vigia/SKILL.md`), fina, que apunta a la guía servida y repite las reglas de feedback. **[Mi decisión]**: la fuente de verdad es la guía servida, y la skill no duplica contenido.

### 9.3 Reglas de feedback para el agente de código (manual-asistido)

- **Matías pega un mensaje de cliente** → el agente crea el ítem: título, descripción entendida, `raw_message` **redactado** (8.2), type, urgency, y service/component **inferidos del código**. Le muestra a Matías lo que creó en una línea.
- **Matías repregunta al cliente** → nota `question`. **El cliente contesta** → nota `answer`.
- **Arranca el trabajo** → `in_progress`. **Bloqueado esperando al cliente** → `waiting_client`. **Entregado** → `done` con `external_ref` (commit o PR).
- **Herramientas MCP:** `create_feedback`, `update_feedback`, `add_feedback_note`, `list_feedback`.

### 9.4 Herramientas MCP (espejo de la API de agente)

`get_integration_guide`, `create_project`, `upsert_components`, `list_projects`, `list_events`, `get_event`, `list_event_groups`, `send_test_event`, `create_feedback`, `update_feedback`, `add_feedback_note`, `list_feedback`, `get_digest`, `list_monitors`, `create_monitor`, `update_monitor`, `run_monitor_check`.

- Descripciones escritas para LLMs: qué hace, cuándo usarla y un ejemplo de valores.
- Transporte HTTP stateless, compatible con `claude mcp add --transport http`, que tiene que funcionar en el plan gratis. SDK concreto: **[Builder]**.

## 10. Agente diario: ejemplo, no parte del hub

**[Decidido]**: el hub no genera el informe. Se entregan dos cosas:

- **`prompts/daily-report.md`:** recibe el digest y produce, en español, el informe en el estilo de la sección 1.
  - Salud por proyecto, errores con service/component y tendencia, monitores, feedback priorizado, acciones sugeridas.
  - Cuándo repreguntar al hub (ej. pedir el stack de un grupo nuevo).
- **Un script de referencia mínimo:** pide `GET /digest`, llama a un LLM configurable (endpoint compatible con OpenAI: xAI/Grok, Anthropic u otro) e imprime el informe.
  - Mandarlo por mail (SMTP gratis, ej. Gmail con app password) es opcional.
  - Dónde corre (GitHub Actions programado, una rutina programada de Claude Code u otro) queda abierto y fuera del MVP del hub.

## 11. Fases y criterios de aceptación

Cada fase se cierra con tests verdes y curl de ejemplo en el README.

| Fase | Entrega | Aceptación |
|---|---|---|
| **1. Ingesta + integración** | Hub base (projects, tokens, components, events, counters, consultas de eventos), `integrate.md`, `llms.txt`, `openapi.json`, `/snippets/reporter.ts`, MCP con las tools de proyectos y eventos. adp conectado: renombrar `HUB_*` → `VIGIA_URL` / `VIGIA_INGEST_TOKEN` en la rama F4.2 y sacar `HUB_PROJECT_SLUG`, porque el proyecto sale del token. | (0) Hub desplegado en la cuenta Cloudflare de Matías (requiere un `wrangler login` suyo, una vez). (a) Desde adp local, un error real llega al hub desplegado con service/component y se consulta por API. (b) **Prueba de integración:** sesión nueva de Claude Code en turnos-medicos, un solo mensaje "Integrá Vigía…", y un error real provocado en dev (app y, si se puede, Edge Functions con `supabase functions serve`) llega por el reporter de la app. Los pasos de producción quedan listos y se corren con el OK de Matías. |
| **2. Feedback** | Modelo, API, notas, tools MCP, reglas en la guía y en el bloque `## Vigía`. | Pegar un mensaje de cliente real en una sesión de adp crea el ítem con type, urgency y service/component correctos. Las notas y los cambios de estado quedan registrados durante el trabajo. |
| **3. Resumen** | `GET /digest` en JSON y md, correlaciones, prompt diario y script de referencia. | Con datos reales de adp y turnos-medicos, el prompt produce un informe del estilo de la sección 1 sin repreguntar lo básico. |
| **4. Monitores** | `http_check`, `status_page`, `heartbeat`, Cron Trigger y retención. | `/api/health` de adp y la status page de Supabase visibles con su estado en el digest. Un heartbeat que deja de llegar pasa a `down`. |
| **5. Urgentes** | Telegram con dedupe por incidente. | Un monitor caído genera un solo aviso, y otro al resolverse. |

## 12. Integración con los proyectos actuales

- **adp:** el lado cliente ya está hecho en la rama `feat/F4.2-observabilidad`, sin mergear:
  - `logError`, unos 30 sitios instrumentados y `/api/health` con DB, cron y config de WhatsApp.
  - Un `POST /api/client-error` para errores de navegador.
  - Pendiente: aplicar la migración `health_cron_status` en cloud.
  - En la fase 1 solo cambian los nombres de variables y se apunta al hub.
- **turnos-medicos:** se integra por el flujo de 9.2, que funciona como prueba real.
  - Vigía se agrega dentro del `web/lib/logError.ts` existente.
  - Hay que cubrir las 4 Edge Functions y los crons.
  - **Sentry se deja como está** por ahora (**[Mi decisión]**): Vigía no depende de él, y sacarlo después es cambiar un archivo.

## 13. Lo que queda librado al builder

Estructura de carpetas, ORM o SQL directo, SDK de MCP, herramienta de tests (sugerencia: `@cloudflare/vitest-pool-workers`), umbrales de rate limit y de muestreo, render del markdown, generación del OpenAPI, nombres exactos de campos del digest (respetando la información de 8.3) y estilo del README. El README va en inglés y castellano (**[Mi decisión]**).
