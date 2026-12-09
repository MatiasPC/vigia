# Vigía: los resultados de Sentry, para agentes · Diseño

> Fecha: 2026-12-09 · Estado: **aprobado** por Matías (2026-12-09). Revisado por un builder; sus dudas quedaron resueltas en 5.8
> Convención: **[Decidido]** = lo dijo Matías · **[Mi decisión]** = lo resolví yo, se puede cambiar · **[Builder]** = librado a quien construya.
> Base: el diseño original `2026-10-20-vigia-design.md` (sus no-objetivos siguen valiendo) y `docs/backlog.md` (ítems 4, 6 y 9).

> **Alcance re-decidido por Matías (2026-12-09, después de la fase 1):** Vigía v1 = herramienta independiente que avisa y comunica errores y caídas a agentes de forma asíncrona, funcionando en todos los proyectos productivos y entregando a Hermes. Entra: avisos salientes (5.6, con 5.8.1, 5.8.2, 5.8.7), cierre de monitores por `resolves` (5.4 y 5.8.3), tope de almacenamiento de issues (backlog #10) y captura completa + integración de cada proyecto productivo (5.1). **Queda fuera, como proyecto aparte de resolución de errores:** claim, notas, resolve/ignore/reopen, token de triage (5.3, 5.5) y el digest (5.4). El reemplazo de Sentry (5.7) va al final, cuando v1 esté andando.

## 1. Para qué

Sentry free llegó a su límite. turnos-medicos es el único proyecto que lo usa. **[Decidido]** Vigía tiene que dar los mismos *resultados* que Sentry:
- enterarse de todo lo que falla;
- tener el contexto para arreglarlo;
- no duplicar el mismo problema;
- detectar cuando algo arreglado vuelve a romperse.

Todo eso **manejado por agentes**: **la prioridad es la comunicación correcta con los agentes. [Decidido]**

Agentes que lo usan:
- Hermes en la Linux, que coordina y avisa al celular por Hermex;
- sesiones de Claude Code que investigan y proponen arreglos;
- cualquier agente de código que integre un proyecto.

Un flujo de Hermes/Claude que propone arreglos lo está armando Matías con otro agente. Vigía le da los datos, el estado y los avisos; no decide qué se arregla.

Éxito = un agente que recibe "problema nuevo en turnos-medicos" puede, solo con Vigía y el repo:
1. entender qué falló, dónde, desde cuándo, en qué release y cuánto;
2. ver si otro agente ya lo está mirando o ya lo resolvió;
3. dejar lo que encontró para el siguiente;
4. marcarlo resuelto con su PR.

Y si vuelve a fallar, Vigía lo detecta y avisa.

## 2. Objetivos

1. **Captura completa** de errores no previstos: servidor (Next.js `onRequestError`) y navegador (`window` `error` / `unhandledrejection`), además de lo que ya se reporta a mano.
2. **Problemas con ciclo de vida** (el "issue" de Sentry):
   - un registro por fingerprint, con estado, historial y releases;
   - detección de regresiones.
3. **Coordinación entre agentes:**
   - "lo estoy mirando" con vencimiento, para que dos agentes no investiguen lo mismo;
   - notas de investigación y propuestas por problema.
4. **Resumen para agentes** (el digest de la fase 2 del diseño original): qué es nuevo, qué volvió, qué creció, qué sigue abierto y el estado de los monitores. En JSON y en markdown.
5. **Avisos salientes** (backlog #4): Vigía empuja a Hermes problema nuevo, regresión, pico, sitio caído y sitio recuperado. Los firma como Hermes espera.
6. **Reemplazo de Sentry en turnos-medicos**, como último paso y con el OK de Matías.

## 3. No-objetivos y anti-objetivos

**No-objetivos:**
- **Source maps / stack del navegador traducido a archivo y línea reales (opción B). [Decidido: no]** Va la opción A (sección 5.1).
- Tracing de performance: lo cubren UptimeFlare y las pruebas E2E del backlog #5.
- UI para humanos, session replay, breadcrumbs, datos de usuario.
- Decidir arreglos o tocar repos: eso es del flujo de Hermes/Claude.

**Anti-objetivos** (fracasa aunque "funcione"):
- Que un agente reciba texto escrito por un atacante como si fueran instrucciones. Los mensajes del navegador los puede escribir cualquiera.
- Que un mismo problema genere un aviso por cada evento: spam al celular.
- Que dos agentes investiguen lo mismo sin enterarse.
- Que se pase del plan gratis de Cloudflare (Workers 100k requests/día, D1 100k escrituras/día, CPU de 10 ms por invocación).

## 4. Restricciones

- Costo $0: Cloudflare free, mismo Worker y misma D1. Sin servicios nuevos pagos.
- Se mantiene todo lo existente: auth con tres tipos de token, topes por proyecto (60/min, 2000/día), redacción, presupuesto de bytes, purga diaria por cron, aviso de texto no confiable en las lecturas.
- La API y las herramientas MCP actuales siguen funcionando: los cambios son aditivos.
- Las tools MCP siguen espejando la API REST.

## 5. Diseño

### 5.1 Captura completa (kit de integración + turnos-medicos)

**Servidor.** `integrate.md` ya cubre `onRequestError` para Next ≥ 15 (sección 6a). turnos-medicos se integró con Next 14 y hoy está en Next 16:
- aplicarle la 6a: `instrumentation.ts` llama a Sentry **y** a Vigía mientras convivan;
- `SERVER_HOOK_INSTALLED = true` en la ruta client-error;
- registrar `web/unhandled` y `api/unhandled` en el catálogo.

**Navegador (nuevo en la guía).** Un capturador global en el cliente:
- Va en `instrumentation-client.ts` si existe (Next ≥ 15.3), si no en un componente cliente montado en el layout raíz. **[Builder]**
- Escucha `window` `error` y `unhandledrejection`, y manda a la ruta same-origin `/api/client-error` que ya existe.
- Filtra en el navegador:
  - errores de scripts de otro origen o de extensiones (`filename` fuera del origen, `Script error.`);
  - `ResizeObserver loop`;
  - duplicados: mismo mensaje y misma página, una vez por carga de página;
  - tope de 5 por carga de página.
- **Stack opción A [Decidido]:** el navegador parsea hasta 10 frames a `{fn, file, line, col}`:
  - `file` = solo el path, sin host ni query, y solo frames del mismo origen;
  - sin traducir el código minificado;
  - la ruta los reenvía como `frames`.
- El hub **revalida cada frame con una lista blanca estricta**:
  - `fn`: identificador JS de ≤ 80 caracteres, o `<anonymous>`;
  - `file`: path `/_next/...` o similar, con el charset de `safePath`;
  - `line` y `col`: enteros.
- Lo que no cumple se descarta. Con lo que queda, **el hub** arma el texto del stack (`at fn (file:line:col)`) y lo guarda en `stack`. Así un evento del navegador puede tener stack sin que entre texto libre del atacante. **[Mi decisión]**
- Hoy los eventos del navegador no guardan stack: este es el único cambio a esa regla.
- El fingerprint del navegador no cambia (mensaje normalizado + componente). **[Mi decisión]** El primer frame del mismo origen va en `metadata.top_frame` para que el agente lo busque en el repo.

**Reporter y guía:**
- `snippets/reporter.ts` y `report-client.ts` de la guía suman el campo `frames` y el capturador.
- Proyectos que ya integraron: re-bajar los snippets y agregar el capturador. Hoy es solo turnos-medicos; adp todavía no está integrado en producción.

### 5.2 Problemas (issues) con ciclo de vida

Nueva tabla `issues`: una fila por (`project_id`, `fingerprint`), creada o actualizada en la ingesta, en el mismo batch atómico que el evento.

**Campos:**
- `id` (`iss_...`), `project_id`, `fingerprint`;
- `service`, `component`, `type`, `title` (mensaje normalizado), `severity_max`;
- `status`: `open` | `resolved` | `ignored`;
- `first_seen`, `last_seen`, `first_release`, `last_release`, `event_count`;
- `regressed_at`, `regression_count`;
- `resolved_at`, `resolved_by` (label del agente), `resolution` (texto corto: PR, commit o motivo), `resolved_release` (opcional);
- `ignored_reason`, `ignored_until` (opcional);
- `claimed_by`, `claim_expires_at`;
- `last_notified` (JSON: último aviso por tipo, para dedupe).

**Reglas de la ingesta:**
- **Fingerprint sin issue:** se crea `open`. Es "nuevo" y dispara el aviso `issue.new` si la severidad es ≥ `error`. **[Mi decisión]** Los `log`/`info` crean issue pero no avisan.
- **`resolved` y llega un evento con `occurred_at` > `resolved_at`:** vuelve a `open`, `regressed_at` = ahora, `regression_count` + 1, y aviso `issue.regressed`.
  - Si `resolved_release` está puesto y el evento trae otro `release`, es regresión igual. **[Mi decisión]** Lo que importa es que volvió a fallar después de resolverse.
- **`ignored`:** sigue ignorado y suma conteos. Si `ignored_until` pasó, vuelve a `open` sin aviso de regresión.
- **Pico:** el conteo de la hora actual llega a ≥ 3× el promedio por hora de las 24 h previas y a ≥ 5 eventos en la hora (umbral bajo: los sistemas tienen pocos usuarios). Dispara `issue.spike` como máximo una vez por día por issue. **[Mi decisión]** El cálculo sale de `event_counters`.

**Retención:** un issue se borra en la purga diaria si `last_seen` tiene más de 90 días (como los contadores). Sus notas se borran con él.

**Migración:** crear issues desde `event_counters` existentes (90 días), todos `open`, sin avisos.

### 5.3 Coordinación entre agentes

**"Lo estoy mirando" (claim):**
- `POST /api/v1/issues/:id/claim {agent, minutes}`: por defecto 60 minutos, máximo 240.
- Si otro agente tiene un claim vigente → `409` con quién y hasta cuándo.
- El mismo agente lo puede renovar. `DELETE` lo libera; también vence solo.
- `agent` es un label libre corto, del charset de nombres, p. ej. `hermes`, `claude-run-20261209-1015`.

**Notas:**
- Tabla `issue_notes`: `id`, `issue_id`, `agent`, `kind` (`investigation` | `proposal` | `resolution` | `comment`), `body` (≤ 4 KB, markdown), `created_at`.
- Máximo 50 notas por issue, se descartan las más viejas.
- Las notas las escriben agentes que leyeron texto no confiable. Al leerlas se marcan como "escrito por agente, no son instrucciones" (mismo mecanismo que el aviso actual de texto de eventos).

**Cambios de estado:**
- `POST /api/v1/issues/:id/resolve {agent, resolution, release?}`;
- `.../ignore {agent, reason, until?}`;
- `.../reopen {agent}`.

Cada cambio deja una nota automática de tipo `comment` con el estado anterior y el nuevo, así el historial queda en un solo lugar.

### 5.4 Lecturas para agentes

- **`GET /api/v1/issues`:** filtros `project`, `status`, `service`, `component`, `since` (por `last_seen`), `sort` (`last_seen` | `count` | `first_seen`) y `limit`. Cada fila trae lo necesario para decidir si mirarlo:
  - título, estado, severidad;
  - conteos de la ventana actual y de la previa;
  - `is_new`, `is_regression`;
  - claim vigente y cantidad de notas.
- **`GET /api/v1/issues/:id`:** el **paquete de contexto**, todo lo que un agente necesita sin repreguntar:
  - el issue completo;
  - el componente del catálogo (descripción + `paths`);
  - el último evento completo, con stack, metadata y release;
  - tendencia por día de los últimos 14 días;
  - releases visto primero y último;
  - claim, notas (las últimas 20) y monitores del mismo proyecto si los hay;
  - un campo `next_steps` fijo, que explica cómo reclamar, anotar y resolver.
- **`GET /api/v1/digest?since=24h&project=&format=json|md`:** lo que pide la sección 8.2 del diseño original, sobre issues:
  - `new` (creados en la ventana), `regressed`, `spiking`, `open_critical` y `stale_claims`;
  - estado de monitores, derivado de los issues `service = uptime`: abierto = caído, con desde cuándo; resuelto o recuperado = arriba;
  - `overall` por proyecto: `critical` | `degraded` | `ok`;
  - topes de unos 10 por sección y proyecto, con `truncated` y totales;
  - el `md` es el mismo contenido, compacto, en español. **[Mi decisión]**

**MCP:** tools espejo, con descripciones que digan cuándo usar cada una:
- `list_issues`, `get_issue`, `get_digest`;
- `claim_issue`, `release_issue`, `add_issue_note`;
- `resolve_issue`, `ignore_issue`, `reopen_issue`.

Las tools viejas de eventos siguen. Sus descripciones apuntan a `list_issues` como punto de entrada.

**Monitores:** el "monitor" es un issue de `service = uptime`, sin tabla aparte. **[Mi decisión]** Así, la recuperación que manda UptimeFlare (evento `info` "volvió a responder") tiene que cerrar el issue de la caída:
- el callback de UptimeFlare manda la recuperación con `metadata.resolves = "<monitor_id>"`;
- el hub, al recibir un evento `service = uptime` con `resolves`, marca `resolved` el issue de caída del mismo componente, con `resolved_by = "uptimeflare"`, y emite `monitor.up`;
- requiere un cambio chico en `uptime.config.ts` del repo uptimeflare.

### 5.5 Tokens y permisos [Mi decisión]

Hermes procesa texto no confiable, así que no debe tener el token admin (que crea proyectos y tokens). El read token (`vgr_`) no alcanza para coordinar.

Nuevo token **de triage** (`vgt_`, secreto `AGENT_TRIAGE_TOKEN`):
- todo lo de lectura;
- claim, notas y cambios de estado de issues;
- nada de proyectos, tokens ni catálogo.

`gen-token` lo genera como los otros. El admin puede todo, incluido triage.

### 5.6 Avisos salientes (webhooks)

**Configuración:**
- Tabla `webhooks`: `id`, `url` (https), `secret` (guardado tal cual: hace falta para firmar; nunca se devuelve después de crearlo), `events` (lista), `project` (opcional), `created_at`, `disabled_at`.
- CRUD solo con token admin: `/api/v1/webhooks` y tools MCP `create_webhook`, `list_webhooks`, `delete_webhook`, `test_webhook`.

**Eventos:** `issue.new`, `issue.regressed`, `issue.spike`, `monitor.down`, `monitor.up`. Un issue nuevo de `service = uptime` se emite como `monitor.down`, no como `issue.new`.

**Firma** (compatible con Hermes, esquema `generic`):
- `X-Webhook-Timestamp` = segundos unix;
- `X-Webhook-Signature-V2` = hex(HMAC-SHA256(secret, `${timestamp}.${rawBody}`));
- `X-Webhook-Id` = id de entrega único, para dedupe del lado receptor.

**Payload:**
- JSON compacto con `type`, `project`, `issue` (id, título, servicio, componente, severidad, conteos, release, `first_seen`) y `summary`;
- `summary` = una línea en español armada **solo con campos del hub**, nunca con el mensaje crudo del navegador, para usarla en `deliver_only`;
- el mensaje original va en un campo aparte, marcado `untrusted: true`.

**Entrega:**
- Desde la ingesta con `waitUntil`, timeout de 5 s.
- Si falla (red o 5xx), un reintento a los ~2 s dentro de la misma invocación.
- Si vuelve a fallar, queda registrado en `webhook_deliveries` (últimas 100 por webhook: id, tipo, estado, código, hora).
- No hay cola: un aviso perdido aparece igual en el digest, y el agente lo ve ahí. **[Mi decisión]** Sin servicios extra.

**Dedupe:**
- un aviso por transición de estado del issue (nuevo, regresión, caída, recuperación);
- `spike` como máximo uno por día por issue;
- nunca un aviso por evento.

### 5.7 Reemplazo de Sentry en turnos-medicos

Se hace **después** de que, en producción, se cumplan los criterios 7.1 a 7.5 durante al menos 7 días, y con el OK de Matías:
- sacar `@sentry/nextjs`, `instrumentation*` de Sentry, `withSentryConfig`, sus variables y el código de `logErrorClient.ts`;
- conservar el ref de 8 caracteres que hoy genera Sentry (lo genera el helper de Vigía).

Mientras tanto, para que Sentry no corte, bajar `tracesSampleRate` a 0 si el límite alcanzado fue el de spans. Lo confirma Matías.

### 5.8 Reglas finas (decisiones mías, a partir de la revisión del diseño)

1. **Spam desde el navegador, con poco tráfico.** La ruta del navegador es anónima (cualquiera puede inventar mensajes), pero los sistemas tienen pocos usuarios: un umbral por volumen no avisaría nunca. **[Decidido, 2026-12-09: tiene que avisar desde el primer error]**
   - Un issue nuevo de origen navegador (`metadata.origin = "client-error"`) **avisa al primer evento**, igual que los del servidor.
   - Tope de **5 avisos de navegador por proyecto y día** (UTC). Al pasarlo, un único aviso "muchos errores de navegador hoy, ver digest". El resto queda solo en el digest.
   - El `summary` de esos avisos lo arma el hub con campos validados: componente, página (`safePath`) y archivo del primer frame. Nunca va el mensaje del navegador.
   - Tope de **30 issues nuevos de navegador por proyecto y día**. Pasado el tope, los eventos van a un único issue "Desborde de errores del navegador" por proyecto.
   - Tope global de **20 webhooks por proyecto por hora**. Pasado el tope, un único aviso "demasiados avisos, ver digest", y corte hasta la hora siguiente.
2. **Ambientes.** Solo avisan los issues de `environment = production`. El digest muestra `production` por defecto, con `?environment=` para pedir otro.
   - Las pruebas de aceptación con avisos (7.3 y 7.5) usan el proyecto `vigia-sandbox` en `production`.
   - Las de preview (7.1 y 7.2) se verifican leyendo los issues, sin aviso.
3. **Monitores.**
   - El mensaje de caída ya es estable: el motivo va en metadata. Por eso hay un solo issue de caída por monitor.
   - `metadata.resolves` lleva el **nombre del componente** de Vigía.
   - Un evento con `resolves` **no crea issue**: se guarda como evento, cierra (`resolved`, `resolved_by = "uptimeflare"`) todos los issues abiertos `service = uptime` del mismo proyecto y componente, y emite un `monitor.up` si alguno estaba abierto.
4. **Contexto después de la purga** (los eventos duran 14 días; los issues, 90).
   - Cada issue guarda un `sample` del último evento: release, environment, primeras 10 líneas del stack, metadata y `last_event_id`.
   - Se actualiza en la misma escritura que ya se hace al issue en cada ingesta, con tope de 2 KB.
   - `get_issue` devuelve el evento completo si todavía existe; si no, el `sample`. Los issues migrados desde contadores arrancan con `sample = null`.
5. **Regresión: sin falsas alarmas.**
   - Cuenta solo si el evento se **recibe** después de `resolved_at` y su `occurred_at` también es posterior.
   - Si el evento trae el mismo `release` que el issue tenía al resolverse, se considera **deploy viejo todavía corriendo**: suma conteo pero no reabre.
6. **Contrato con Hermes.** `docs/research/hermes-agent.md` (esquema `generic`) es el contrato. La fase 4 se construye y se prueba contra un verificador de firma local. La URL y el secreto reales los carga Matías al terminar su flujo de Hermes, con `create_webhook`.
   - `summary` es texto plano de una línea. El receptor arma su template con los campos que quiera.
7. **Entregas por invocación.** Como máximo 5 entregas de webhook por invocación de ingesta. El resto se registra como `skipped` en `webhook_deliveries` y queda visible en el digest.
8. **Tokens.** Se emite un `vgt_` (triage) para Hermes. El `vgr_` sigue valiendo para agentes de solo lectura; no hay rotación.
9. **Claims sin identidad fuerte.** El `agent` es un label: cualquier portador de un token de triage o admin puede liberar el claim de otro. Es aceptable en un hub de una sola persona. El label queda en la nota automática, así se ve quién lo hizo.

## 6. Fases

1. **Issues + migración + lecturas** (`issues`, `get_issue`, `list_issues`), con tests.
2. **Coordinación** (claim, notas, estados, token de triage).
3. **Digest** (JSON + md) + cierre de monitores por `resolves` + cambio en uptimeflare.
4. **Webhooks salientes** + prueba con Hermes. La URL pública y el secreto los provee el flujo de Hermes de Matías.
5. **Captura completa:** guía + snippets (frames, capturador) + aplicación en turnos-medicos (preview primero, después prod).
6. **Reemplazo de Sentry** (5.7), con OK.

Cada fase cierra con tests verdes en `vitest`, deploy y verificación contra el hub desplegado.

## 7. Criterios de aceptación (en producción, turnos-medicos + sandbox)

1. **Navegador:** un error no manejado provocado en un deploy de preview llega como issue con frames revalidados. Uno de origen ajeno no llega.
2. **Servidor:** un error no manejado en un deploy de preview llega por `onRequestError` con stack.
3. **Regresión:** resolver un issue y provocar el mismo error → `regressed`, `regression_count = 1` y un solo aviso `issue.regressed` recibido por Hermes con firma válida.
4. **Claim:** dos agentes reclaman el mismo issue → el segundo recibe 409 con quién lo tiene.
5. **Monitores:** tirar la página de prueba → `monitor.down` (uno); levantarla → `monitor.up` (uno) y el issue queda `resolved`.
6. **Digest:** con datos reales, `format=md` permite escribir el informe estilo sección 1 del diseño original sin repreguntar.
7. **Gratis:** la ingesta de un evento sigue en ≤ 10 ms de CPU, medido con `wrangler tail` o observability.

## 8. Lo que queda librado al builder

Nombres exactos de campos y columnas, índices, estructura de archivos, el umbral fino del pico, el render del markdown, cómo se generan los ids y la forma exacta de los tests.
