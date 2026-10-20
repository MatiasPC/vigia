# Vigía — salud de proyectos, pensada para agentes · Diseño

> Fecha: 2026-10-20 · Estado: **aprobado** (2026-10-20)
> "Vigía" es nombre provisorio (decisión mía; se cambia sin costo).
> Convención del documento: **[Decidido]** = lo dijo el desarrollador · **[Mi decisión]** = lo resolví yo y puede cambiarse · **[Builder]** = queda librado a quien construya.

---

## 1. Para qué existe

Matías lleva una software factory chica (Solvi) y solo hace sistemas web.

- Hoy se entera de que algo se rompió **cuando un cliente le escribe por WhatsApp**.
- Revisa a mano las status pages de proveedores (Supabase, etc.).

Vigía es un backend chico que **junta errores, heartbeats y monitores con contexto rico** (proyecto, service, component) y lo expone para **agentes**:

- **Los agentes de código** (Claude Code u otros) integran un proyecto con un solo mensaje.
- **Un agente diario** (Grok, Claude u otro; todavía no existe) lee un resumen y le manda a Matías un informe accionable por mail.

El hub **no** genera el informe: solo prepara y expone los datos. **[Decidido]**

**El feedback de clientes (bugs, cambios, features) va en una herramienta separada, también liviana. [Decidido]**

- Vigía no lo guarda.
- Las dos herramientas no dependen una de otra en código.
- Comparten solo convenciones: el slug del proyecto y los nombres de service/component (ver 9.2, paso 9). Así el agente diario puede cruzar los dos resúmenes.

### El tipo de informe que tiene que poder salir de estos datos (la parte de salud)

> "Proyecto X: error en service `api/payments`, component `webhook-handler` (2 veces en 24h). Monitor Supabase: ok. Acción: revisar el handler del webhook."

---

## 2. Objetivos, en orden de prioridad

Orden **[Decidido]** sobre la lista original, quitando el feedback:

1. **Ingesta de eventos con buen contexto** (service/component).
2. **Endpoint de resumen rico** para el agente diario.
3. **Monitores externos simples** (aunque el chequeo sea poco frecuente).
4. **Notificaciones urgentes**, solo cuando 1–2 estén sólidos.

**Transversal e igual de importante que el hub: la integración tiene que ser trivial para un agente de código. [Decidido]**

- En cualquier proyecto web, un mensaje tipo "integrá Vigía: <url>" alcanza para que el agente instrumente el proyecto y deje datos útiles fluyendo.
- Un endpoint único más un token alcanzan para empezar a mandar eventos.
- Si integrar es engorroso, no se va a usar en todos los proyectos.

## 3. No-objetivos

- Feedback de clientes: es otra herramienta. **[Decidido]**
- Reimplementar Sentry: nada de UI de issues, session replay, tracing ni búsqueda de logs. **[Decidido]**
- Dashboards para humanos. La UI puede no existir en el MVP. **[Decidido]**
- Generar el informe final dentro del hub. **[Decidido]**
- Multi-usuario o multi-tenant tipo SaaS: es el hub de una persona o factory. **[Mi decisión]**
- iOS. **[Decidido]**

## 4. Anti-objetivos: lo que lo haría fracasar aunque "funcione"

- **Integración engorrosa:** pasos manuales, configuración a mano por proyecto, docs que hay que leer.
- **Depender de un SaaS pago o con límites** (Sentry u otro). Tiene que ser gratis y open source. **[Decidido]**
- **Payloads de conteos sin contexto:** el agente tiene que poder decir "el problema está en el service X, component Y".
- **Filtrar al hub datos personales** de los usuarios de los clientes: adp tiene DNI, teléfonos y conversaciones (Ley 25.326); turnos-medicos tiene datos clínicos.
- **Que una caída del hub rompa o frene a las apps cliente:** reportar nunca tira excepción ni bloquea.
- **Ruido:** una tormenta de errores no puede tapar el resumen ni agotar las cuotas gratis.

## 5. Restricciones

- **Gratis para correr y open source.** Licencia MIT **[Mi decisión]**, igual que Cadence.
- **Liviano**, fácil de correr local y de probar con curl.
- **Sin dependencias de SaaS externos** en el camino crítico.
- **Apps cliente actuales:**
  - **adp**: Next.js 16 / React 19 en Vercel, Supabase (sa-east-1), `pg_cron`, webhook de WhatsApp.
  - **turnos-medicos**: Next.js 14 en Vercel, Supabase, 4 Edge Functions en Deno (`whatsapp-webhook`, `whatsapp-reminders`, `calendar-sync`, `cancellation-emails`) y `pg_cron`. Ya tiene Sentry y un punto único de reporte (`web/lib/logError.ts`).
- **Lección de turnos-medicos (incidente 2026-10-13):** los crons con `pg_net` llenan `net._http_response`, y eso contribuyó a la caída por memoria. No proponer heartbeats por `pg_net` de alta frecuencia.

## 6. Arquitectura [Mi decisión]

### Dónde corre

**Cloudflare Workers + D1 (SQLite) + Cron Triggers**, en TypeScript, con **Hono** como router.

**Por qué:**
- El plan gratis incluye crons frecuentes (necesarios para los monitores) y base de datos.
- Aloja un servidor MCP remoto en el mismo Worker.
- Matías ya usa Cloudflare.
- `wrangler dev` corre todo local, con D1 local y sin cuenta, para probar con curl.

**Descartado:**
- Vercel Hobby: los crons corren 1 vez por día y no admite uso comercial.
- Supabase free: los monitores dependerían de `pg_cron` + `pg_net`, que es justo lo que dio problemas.
- VPS: no es gratis.

**Límites del plan gratis que condicionan el diseño (el builder debe verificarlos):**
- ~10 ms de CPU por invocación. El I/O no cuenta, así que la agregación se hace en SQL y no en JS.
- D1: ~100k filas escritas y ~5M leídas por día.

**Portabilidad:** el acceso a datos va detrás de una capa chica, con SQL compatible con SQLite. Eso permite sumar después un runner Node + SQLite para quien quiera alojarlo por su cuenta. **No** se construye en el MVP.

### Piezas

```
apps cliente ──(token de ingesta)──► POST /api/v1/events, /api/v1/heartbeats/:name
agente de código ──(token de agente)──► MCP /mcp  ·  REST /api/v1/*  ·  GET /integrate.md
agente diario ──(token de agente)──► GET /api/v1/digest  ──► informe por mail a Matías
Cron Trigger (cada 30 min) ──► corre monitores · evalúa heartbeats · purga retención (1 vez por día)
```

### Autenticación: dos tipos de token [Mi decisión]

**Token de agente** (uno, secreto del Worker `AGENT_TOKEN`):
- Acceso total: leer todo y gestionar proyectos, tokens, catálogo y monitores.
- Vive en la configuración del MCP o en el entorno de la máquina de Matías y del agente diario.

**Token de ingesta** (uno por proyecto):
- Lo crea el agente al integrar: `POST /api/v1/projects` lo devuelve **una sola vez**. Se guarda hasheado (SHA-256).
- Solo permite mandar eventos y heartbeats **de ese proyecto**. El proyecto se deduce del token; si el payload trae `project`, se valida que coincida.
- Vive en las variables de entorno de servidor de cada app.

**Por qué separados:** si se filtra el de un cliente, no se pueden leer los datos de los demás.

**Sin autenticación:** `GET /integrate.md`, `GET /llms.txt`, `GET /api/v1/openapi.json`, `GET /snippets/*` y `GET /health`. Ninguno contiene secretos.

## 7. Modelo de datos

Base: el modelo sugerido en el pedido original. Lo marcado ➕ es agregado mío.

- **projects**: id, slug (único), name, description, url, repo_url ➕, created_at.
- **ingest_tokens** ➕: id, project_id, token_hash, label, created_at, last_used_at, revoked_at.
- **components** ➕ (catálogo): id, project_id, service, component, description, paths (json: archivos o carpetas), documented (bool), created_at, updated_at. Único por (project, service, component).
  - Lo registra el agente al integrar.
  - Si llega un evento con service/component desconocido, se crea con `documented=false`. Nunca se rechaza el evento.
  - Así el resumen puede decir "`whatsapp-send` (`lib/bot/whatsapp.ts`, envío a Meta)" y no solo un nombre.
- **events**: id, project_id, service, component, type (`error` | `log`), severity (`info` | `warning` | `error` | `critical`), message, stack, ref ➕, fingerprint ➕, environment ➕, release ➕, metadata (json), occurred_at, received_at.
  - El `fingerprint` lo calcula el hub: hash de project + service + component + type + mensaje normalizado (sin números, UUIDs ni hex largos).
- **event_counters** ➕: fingerprint, bucket por hora, count.
  - Se incrementa siempre.
  - La fila completa en `events` se guarda solo hasta N por fingerprint por hora. El umbral es **[Builder]**.
  - Los conteos del resumen salen de acá. Así una tormenta no agota D1 ni tapa el resumen.
- **monitors**: id, project_id (nullable = global), name, service, component (contexto), type (`http_check` | `status_page` | `heartbeat`), config (json), interval_seconds, enabled, last_status (`ok` | `degraded` | `down` | `unknown`), last_checked_at, last_change_at, consecutive_failures, created_at.
- **monitor_results**: id, monitor_id, status, latency_ms, details (texto o json truncado), checked_at.
  - En heartbeats se guarda solo cuando cambia el estado **[Mi decisión]**, para evitar una escritura por ping.
- **Retención** **[Mi decisión]**, valores ajustables: events 30 días, monitor_results 30 días, counters 90 días.

## 8. Contratos

- Todo es JSON y va versionado bajo `/api/v1`.
- **Errores pensados para agentes:** `{"error":{"code":"invalid_field","field":"service","message":"service is required, e.g. 'api', 'bot', 'web'"}}`.
- La API y los identificadores van en inglés **[Mi decisión]**, por ser open source y para agentes.

### 8.1 Ingesta (token de ingesta) — prioridad 1

`POST /api/v1/events` acepta un evento o un array de hasta 50, y responde `202 {accepted, ids}`.

El contrato ya está implementado del lado cliente en adp (rama `feat/F4.2-observabilidad`, `lib/observability/logError.ts`):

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

- **Obligatorios:** service, component, type y message. El resto es opcional; `occurred_at` toma por defecto el momento de recepción.
- **Límites [Mi decisión]:** message 1 KB, stack 16 KB, metadata 4 KB y plana, batch ≤ 50. Rate limit por token, con umbral **[Builder]**.
- **Red de seguridad de privacidad en el hub [Mi decisión]:** además de la redacción que hace el cliente, el hub tapa emails y secuencias largas de dígitos en message, stack y metadata.

### 8.2 Resumen para el agente diario (token de agente) — prioridad 2

`GET /api/v1/digest?since=24h&project=<slug opcional>&format=json|md`

**Es el contrato más importante para el agente.** Los campos exactos son **[Builder]**; la información que llevan, no. Forma:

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
    }]
  }],
  "global_monitors": [ ]
}
```

- **Agrupado por fingerprint**, con el conteo de la ventana actual y el de la anterior (tendencia), más `is_new`.
- **Topes:** ~10 grupos por proyecto, priorizados por severidad y conteo. Si se recorta, `truncated: true` con los totales, para que el agente sepa que hay más.
- **`format=md`:** el mismo contenido como markdown compacto, para agentes que consumen texto, con menos tokens.
- **Consultas de detalle** para que el agente repregunte:
  - `GET /api/v1/events?project=&service=&component=&severity=&type=&since=&fingerprint=&ref=&limit=`
  - `GET /api/v1/events/:id` (stack completo)
  - `GET /api/v1/events/groups?project=&since=`

### 8.3 Monitores (token de agente) — prioridad 3

- CRUD en `/api/v1/monitors`, más `POST /api/v1/monitors/:id/check` (correr ahora) y `GET /api/v1/monitors/:id/results`.
- Un único Cron Trigger **cada 30 min [Decidido]** corre los monitores vencidos según su `interval_seconds` (por defecto 30 min, y no se admiten intervalos menores). Pocos chequeos, cuota sobrada.

**`http_check`**
- Config: `{url, method, expected_status, timeout_ms, keyword?, json_status_path?}`.
- Con `json_status_path: "status"` lee directamente el contrato de `/api/health` de adp (`ok` | `degraded` | `down`) y guarda el resumen de `checks` en `details`.
- Un 503 o un timeout cuenta como `down`.

**`status_page`**
- Formato Atlassian Statuspage (`/api/v2/summary.json`), que usan Supabase, Cloudflare, GitHub y otros.
- Config: `{url, components?: [nombres]}`, para filtrar componentes (por ejemplo, la región de Supabase).
- Mapea `none` / `minor` / `major` / `critical` a ok / degraded / down.
- Otros formatos quedan para después.

**`heartbeat`**
- `POST /api/v1/heartbeats/:name` (token de ingesta), con body opcional `{service, component, every_seconds, grace_seconds, status: "ok"|"fail", message}`.
- **El primer ping crea el monitor solo.** Cero configuración manual.
- Pasa a `down` si `ahora > último_ping + every + grace`.

**Anti-parpadeo [Mi decisión]:** si un chequeo falla, se reintenta una vez en la misma corrida (a los ~5 s) y recién si vuelve a fallar el monitor pasa a `down`. Con chequeos cada 30 min, esperar a la siguiente corrida demoraría el aviso una hora.

### 8.4 Notificaciones urgentes — prioridad 4, solo si 1–2 están sólidos

**[Decidido]**: aviso inmediato por **Telegram**.

- Un solo aviso por incidente, y otro cuando se resuelve.
- Disparan: un monitor que pasa a `down`, o un grupo de errores `critical` nuevo.
- Lo demás espera al informe diario.
- El detalle (bot token, chat id, dedupe) es **[Builder]**, dentro de esas reglas.

## 9. Kit de integración para agentes de código (transversal, igual de importante que el hub)

### 9.1 Puesta en marcha, una sola vez, en la máquina de Matías

1. `wrangler deploy` del hub (o `wrangler dev` local) y cargar `AGENT_TOKEN` como secreto.
2. `claude mcp add --transport http vigia https://<hub>/mcp --header "Authorization: Bearer <AGENT_TOKEN>"`.

Otros agentes reciben la misma información por URL, más la API REST.

### 9.2 Integrar un proyecto con un solo mensaje

> "Integrá Vigía en este proyecto: https://<hub>/integrate.md"

**La guía la sirve el hub**: `GET /integrate.md`, también disponible como tool MCP `get_integration_guide`, con la URL del hub ya interpolada. Así nunca queda desfasada de la API. La guía le indica al agente de código:

1. **Qué tiene que lograr y cuándo está terminado** (paso 10).
2. **Qué necesita:** la URL del hub y el token de agente, por MCP o por la variable `VIGIA_AGENT_TOKEN`. Si faltan, le pide a Matías **exactamente eso** y nada más.
3. **Explorar el código y armar el catálogo de service/component.**
   - service = capa: `web`, `api`, `bot`, `email`, `cron`, `edge`…
   - component = parte concreta, con una línea de descripción y sus paths.
   - Crear el proyecto (slug, nombre, url, repo) y registrar el catálogo.
4. **Guardar el token de ingesta** en el env local: `VIGIA_URL` y `VIGIA_INGEST_TOKEN`, solo servidor, nunca `NEXT_PUBLIC_`.
   - **Todo lo local lo hace el agente solo.**
   - **Lo de producción lo prepara, pero no lo ejecuta por su cuenta [Mi decisión]:** variables en Vercel (`vercel env add`), secretos de Supabase para las Edge Functions (`supabase secrets set`), `supabase functions deploy` y migraciones.
     - Arma los comandos exactos, se los muestra a Matías y los corre recién con su OK en esa sesión, si el CLI está logueado. Si no, Matías los copia.
     - **Por qué:** son cambios en producción de clientes, y las reglas de los dos repos piden cuidado con prod.
   - **Lo único que le queda a Matías es dar ese OK.**
5. **Copiar el reporter** desde `GET /snippets/reporter.ts`.
   - Sin dependencias, solo usa `fetch`. Corre en Node, Edge y Deno.
   - Nunca tira excepción ni bloquea: en Next 15+ usa `after()`, y en Next 14 `waitUntil` o `await` con timeout de 2 s.
   - Redacta datos personales.
   - Base: `logError` / `sendToHub` de adp.
6. **Engancharlo en los puntos naturales**, con una receta por stack servida en la guía:
   - **Next.js App Router:** `onRequestError` en `instrumentation.ts`, pantallas de error que reportan a través de una ruta de servidor, `catch` de server actions y de rutas API, y los `catch {}` silenciosos.
   - **Supabase Edge Functions (Deno).**
   - **Node genérico.**
   - **Regla de esperado vs. inesperado:** validaciones, permisos y reglas de negocio no se reportan. Referencia: `lib/observability/errores.ts` de adp.
7. **Monitores:**
   - Crear un `/api/health` si no existe (contrato de adp) y registrar un `http_check` con `json_status_path`.
   - Registrar las status pages de los proveedores detectados (por ejemplo, la dependencia `@supabase/*` implica la status page de Supabase).
   - Agregar un heartbeat al final de cada job programado de la app.
   - **Para `pg_cron`:** preferir exponer el estado de los jobs en `/api/health`, como hizo adp con `health_cron_status()`, antes que pings por `pg_net`.
8. **Privacidad:** nada de datos personales ni de contenido de mensajes en los eventos.
9. **Dejar un bloque `## Vigía` en el `CLAUDE.md` / `AGENTS.md` del proyecto**, para que cualquier sesión futura lo sepa sin volver a leer la guía:
   - el slug;
   - el catálogo resumido de service/component, que es también la convención compartida con la herramienta de feedback;
   - cómo reportar desde código nuevo.
10. **Verificar a través del reporter de la propia app, no con un atajo:**
    - Levantar la app en dev y provocar un error real de prueba (por ejemplo, una ruta o un script de prueba que llame a `reportEvent`).
    - Consultarlo por la API y confirmar que llegó con el service/component correctos.
    - `send_test_event` solo chequea la conexión con el hub; no cuenta como verificación.
    - Reportarle a Matías qué quedó y qué falta, incluidos los comandos de producción pendientes.

**Skill en el repo [Mi decisión]:** también va una skill para Claude Code (`skills/vigia/SKILL.md`), fina, que apunta a la guía servida. La fuente de verdad es la guía; la skill no duplica contenido.

### 9.3 Herramientas MCP (espejo de la API de agente)

`get_integration_guide`, `create_project`, `upsert_components`, `list_projects`, `list_events`, `get_event`, `list_event_groups`, `send_test_event`, `get_digest`, `list_monitors`, `create_monitor`, `update_monitor`, `run_monitor_check`.

- Las descripciones van escritas para LLMs: qué hace la tool, cuándo usarla y un ejemplo de valores.
- Transporte HTTP stateless, compatible con `claude mcp add --transport http`, que funcione en el plan gratis. El SDK concreto es **[Builder]**.

## 10. Agente diario: es un ejemplo, no parte del hub

**[Decidido]**: el hub no genera el informe. Se entrega:

- **`prompts/daily-report.md`**: recibe el digest y produce el informe en español, en el estilo de la sección 1.
  - Cubre salud por proyecto, errores con service/component y tendencia, monitores y acciones sugeridas.
  - Explica cuándo repreguntar al hub (por ejemplo, pedir el stack de un grupo nuevo).
  - Prevé un hueco para sumar el resumen de la herramienta de feedback cuando exista, cruzándolos por slug + service/component.
- **Un script de referencia mínimo**: pide `GET /digest`, llama a un LLM configurable (endpoint compatible con OpenAI: xAI/Grok, Anthropic u otro) e imprime el informe.
  - El envío por mail es opcional (SMTP gratis, por ejemplo Gmail con app password).
  - Dónde corre (GitHub Actions programado, una rutina programada de Claude Code u otro) queda abierto y fuera del MVP del hub.

## 11. Fases y criterios de aceptación

Cada fase se cierra con tests verdes y ejemplos de curl en el README.

| Fase | Entrega | Aceptación |
|---|---|---|
| **1. Ingesta + integración** | Hub base: projects, tokens, components, events, counters y consultas de eventos. Además `integrate.md`, `llms.txt`, `openapi.json`, `/snippets/reporter.ts` y MCP con las tools de proyectos y eventos. adp conectado: en la rama F4.2 se renombra `HUB_*` → `VIGIA_URL` / `VIGIA_INGEST_TOKEN` y se saca `HUB_PROJECT_SLUG`, porque el proyecto sale del token. | (0) Hub desplegado en la cuenta Cloudflare de Matías (requiere un `wrangler login` suyo, una sola vez). (a) Desde adp local, un error real llega al hub desplegado con service/component y se consulta por la API. (b) **Prueba de integración:** en una sesión nueva de Claude Code en turnos-medicos, un solo mensaje "Integrá Vigía…" alcanza para que un error real provocado en dev llegue por el reporter de la app (en la app y, si se puede, en las Edge Functions con `supabase functions serve`). Los pasos de producción quedan listos y se corren con el OK de Matías. |
| **2. Resumen** | `GET /digest` en JSON y md, prompt diario y script de referencia. | Con datos reales de adp y turnos-medicos, el prompt produce un informe del estilo de la sección 1 sin repreguntar lo básico. |
| **3. Monitores** | `http_check`, `status_page`, `heartbeat`, Cron Trigger y retención. | `/api/health` de adp y la status page de Supabase aparecen con su estado en el digest. Un heartbeat que deja de llegar pasa a `down`. |
| **4. Urgentes** | Telegram con dedupe por incidente. | Un monitor caído genera un solo aviso, y otro al resolverse. |

## 12. Integración con los proyectos actuales

**adp**
- El lado cliente ya está hecho en la rama `feat/F4.2-observabilidad`, sin mergear:
  - `logError`, unos 30 sitios instrumentados y `/api/health` (DB, cron y configuración de WhatsApp);
  - `POST /api/client-error` para errores del navegador.
- Pendiente: aplicar la migración `health_cron_status` en cloud.
- En la fase 1 solo cambian los nombres de las variables y se apunta al hub.

**turnos-medicos**
- Se integra por el flujo de 9.2, como prueba real.
- Vigía se agrega dentro del `web/lib/logError.ts` existente, más las 4 Edge Functions y los crons.
- **Sentry se deja como está por ahora [Mi decisión]:** Vigía no depende de él, y sacarlo después es cambiar un archivo.

## 13. Lo que queda librado al builder

- Estructura de carpetas, ORM o SQL directo, SDK de MCP.
- Herramienta de tests (sugerencia: `@cloudflare/vitest-pool-workers`).
- Umbrales de rate limit y de muestreo.
- Render del markdown y generación del OpenAPI.
- Nombres exactos de los campos del digest, respetando la información de 8.2.
- Estilo del README, que va en inglés y en castellano **[Mi decisión]**.
