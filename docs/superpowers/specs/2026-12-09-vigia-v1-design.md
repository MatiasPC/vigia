# Vigía v1: central de errores y caídas para tus proyectos web, instalable por cualquiera · Diseño

> Fecha: 2026-12-09 · Estado: borrador para revisión de Matías.
> Convención: **[Decidido]** = lo dijo Matías · **[Mi decisión]** = lo resolví yo, se puede cambiar · **[Builder]** = librado a quien construya.
> Reemplaza el alcance de `2026-12-09-vigia-paridad-sentry-design.md` para v1. De ese diseño sigue valiendo lo ya construido (issues, sección 5.2 y fase 1) y las reglas que este documento cita. Lo demás queda fuera (sección 3).

## 1. Para qué

Un desarrollador mantiene muchos sitios en producción. Hoy se entera de que algo falla cuando se lo cuenta un usuario. **[Decidido]** Vigía es la herramienta que:

- **centraliza** los errores y las caídas de todos sus proyectos web;
- **avisa** cuando algo falla, de forma asíncrona, a sus agentes (Hermes en el caso de Matías, cualquier otro en el de los demás);
- **la instala cualquiera** en su propia cuenta gratis de Cloudflare;
- **suma proyectos fácil**, sean apps con servidor o sitios estáticos.

Éxito:
- Matías tiene adp, turnos-medicos, terraza-marina y crm-opting reportando errores y caídas, incluidos subdominios.
- Cada falla nueva o caída le llega a Hermes una sola vez, con lo necesario para entenderla.
- Otro desarrollador, con una cuenta de Cloudflare y Node, deja su Vigía andando y su primer proyecto integrado en menos de 15 minutos, sin leer el código.

## 2. Objetivos, no-objetivos, anti-objetivos

**Objetivos:**
1. **Avisos por webhook** con el estándar abierto Standard Webhooks, para cualquier agente o automatización. **[Decidido: solo webhook por ahora]**
2. **Monitoreo de caídas integrado**, con intervalo configurable por monitor (15 minutos por defecto) y varios monitores por proyecto (subdominios, rutas). **[Decidido]**
3. **Sitios estáticos** sin servidor reportan errores del navegador con una llave pública y un `<script>`. **[Decidido]**
4. **No se sobrecarga con muchos proyectos:** nunca se pasa del plan gratis de Cloudflare, se agreguen 4 o 40. Los avisos de "problema nuevo" y "sitio caído" salen siempre. **[Decidido]**
5. **Instalador `npx create-vigia`** para crear el hub propio y sumar proyectos. **[Decidido]**
6. **Repo público** sin datos, URLs ni IDs de Matías. **[Decidido]**
7. Los **4 proyectos de Matías** integrados, con sus monitores. **[Decidido]**

**No-objetivos (v1):**
- Resolución de errores, que es un proyecto aparte: claim, notas, resolve/ignore/reopen, token de triage, digest diario. **[Decidido]**
- Otros canales: Telegram, Slack, Discord, mail. **[Decidido: después, si escala o lo piden]**
- **Panel visual / status page:** proyecto aparte, nuestro, que consume la API de Vigía. **[Decidido]** v1 deja los datos listos (sección 5.2), nada más.
- Versión self-hosted fuera de Cloudflare (Docker + SQLite). **[Mi decisión]** Es posible después, porque D1 es SQLite y Hono corre en cualquier lado, pero duplica mantenimiento.
- Aviso de certificado TLS por vencer: un Worker no puede leer la fecha del certificado con `fetch`. Un certificado roto o vencido sí se detecta, como caída.
- Descubrir subdominios automáticamente: se registran a mano o con el instalador.
- Reemplazo de Sentry en turnos-medicos: va después de v1.

**Anti-objetivos (fracasa aunque "funcione"):**
- Que el repo público o el paquete npm expongan URLs, tokens, IDs o nombres de proyectos de Matías.
- Que un evento o una tormenta de errores genere un aviso por evento: spam al agente.
- Que sumar proyectos haga que Vigía se pase de los límites gratis, deje de recibir o deje de avisar.
- Que texto escrito por un visitante anónimo le llegue a un agente como instrucciones. Los avisos se arman solo con campos validados por el hub.
- Que una llave de navegador permita leer datos o hacer algo más que mandar errores de su proyecto.
- Que integrar un proyecto requiera entender cómo está hecho Vigía.

## 3. Restricciones

**Plan gratis de Cloudflare** (verificado en la documentación, 2026-12-09). Valen para toda la cuenta del desarrollador, no por proyecto:

| Recurso | Límite |
|---|---|
| Requests a Workers | 100.000 por día |
| CPU por invocación | 10 ms (también en el cron) |
| Pedidos de salida | 50 externos por invocación; 6 conexiones simultáneas |
| Duración del cron | Hasta 15 minutos de reloj |
| Cron Triggers | 5 por cuenta |
| D1 | Unas 100.000 filas escritas por día, 5 millones leídas, 500 MB por base |
| Static Assets | Gratis e ilimitados (no cuentan como requests) |

Además:
- **Costo $0:** sin servicios nuevos ni pagos.
- **Se mantiene lo existente:** API, tools MCP, auth con tipos de token, redacción, topes, purga y aviso de texto no confiable. Los cambios a la API son aditivos.
- **Stack:** TypeScript, Hono, zod, D1, SDK de MCP; el instalador también en TypeScript/Node.
- Matías ya tiene un hub desplegado con datos. v1 se aplica encima con migraciones aditivas, sin perder issues.

## 4. Enfoques considerados

| Decisión | Opciones | Elegida |
|---|---|---|
| **Instalación para otros** | A) repo público + botón "Deploy to Cloudflare"; B) repo privado + plantilla pública sincronizada; C) instalador `npx create-vigia` | **C, con repo público. [Decidido]** Es la mejor experiencia para desarrolladores. Cuesta mantener y publicar un paquete npm. |
| **Caídas** | Seguir con UptimeFlare aparte; monitoreo dentro de Vigía | **Dentro. [Decidido]** Una sola herramienta que instalar. Se pierde el panel visual, que queda como proyecto propio aparte. |
| **Sitios estáticos** | Llave pública de navegador + `<script>`; intermediario desplegado por cada sitio | **Llave pública. [Decidido]** Pegar una línea contra desplegar algo por sitio. |
| **Formato de avisos** | Standard Webhooks; esquema propio de Hermes (`X-Webhook-Signature-V2`); los dos | **Solo Standard Webhooks. [Mi decisión]** Hermes lo acepta según `docs/research/hermes-agent.md` (verificarlo en la Task de Hermes), igual que cualquier receptor estándar. |
| **Muchos proyectos** | Solo topes por proyecto (hoy); presupuesto global de la cuenta repartido | **Presupuesto global. [Decidido]** |

## 5. Diseño

### 5.1 Avisos por webhook

**Destinos:**
- Tabla `webhooks`: `id`, `url` (solo https), `secret`, `events` (lista), `project` (opcional; null = todos), `created_at`, `disabled_at`.
- El `secret` se genera en el hub con el formato `whsec_` + base64 (de Standard Webhooks) y se muestra una sola vez.
- CRUD solo con el token admin: REST `/api/v1/webhooks`, tools MCP `create_webhook`, `list_webhooks`, `delete_webhook`, `test_webhook`, y en el instalador `create-vigia webhook add <url>`.

**Eventos [Mi decisión]:**

| Evento | Cuándo |
|---|---|
| `issue.new` | Issue nuevo de severidad ≥ `error` |
| `issue.spike` | Pico (regla de 5.2 del diseño anterior), como máximo una vez por día por issue |
| `monitor.down` | Caída confirmada (5.2) |
| `monitor.up` | El monitor vuelve |
| `hub.budget` | El hub llegó a su presupuesto diario (5.4), una vez por día |
| `test` | Lo manda `test_webhook` |

`issue.regressed` no está en v1: sin resolve, nada que no sea un monitor se resuelve.

**Firma (Standard Webhooks):**
- Headers `webhook-id`, `webhook-timestamp` (segundos unix) y `webhook-signature`.
- `webhook-signature` = `v1,` + base64(HMAC-SHA256(secret decodificado, `${id}.${timestamp}.${body}`)).

**Payload:** JSON compacto con:
- `type`, `timestamp` y `project` (slug);
- `issue` o `monitor`: id, título, servicio, componente, severidad, conteos, release, `first_seen`, URL o motivo;
- `summary`: una línea en inglés armada **solo con campos del hub**;
- `untrusted`: el mensaje original, si lo hay, en un campo aparte y marcado.

Para browser, el `summary` nunca incluye el mensaje (ver 5.8.1 del diseño anterior).

**Entrega:**
- Desde la invocación que detecta el evento, con `waitUntil` y timeout de 5 s, y un reintento a los ~2 s si falla por red o 5xx.
- Cada entrega queda en `webhook_deliveries`: últimas 100 por webhook, con id, tipo, estado, código y hora.
- Sin cola: un aviso perdido queda visible en `list_issues` y en las entregas.
- Máximo 5 entregas por invocación.
  - Si una invocación genera más transiciones para un mismo webhook (p. ej. 8 monitores caen en la misma pasada), van en **un solo aviso `digest`** con la lista. Así ninguna caída queda sin avisar. **[Mi decisión]**
  - Solo se marca `skipped` lo que ni así entra.

**Dedupe y topes** (de 5.6 y 5.8.1–5.8.2 del diseño anterior):
- Un aviso por transición, nunca uno por evento.
- Solo avisan issues de `environment = production`. Los monitores avisan siempre.
- Navegador: como máximo 5 avisos por proyecto y día, y después un único aviso de "muchos errores de navegador hoy".
- Global: como máximo 20 avisos de issues por proyecto por hora, y después un aviso de "demasiados avisos" y corte hasta la hora siguiente.
- `monitor.down` y `monitor.up` **no** cuentan para ese tope: una caída siempre se avisa. **[Mi decisión]**
- La deduplicación se apoya en `issues.last_notified`.
- Las entregas escriben una fila por aviso, no por evento. Con los topes de arriba quedan en cientos por día como mucho, dentro del margen de 5.4.

### 5.2 Monitores de caídas

**Datos:**
- Tabla `monitors` con:
  - identidad: `id`, `project_id`, `name` (charset de componentes, único por proyecto, p. ej. `www`, `api-health`), `url` (http o https), `interval_minutes` (1, 5, 15, 30 o 60; por defecto 15);
  - criterio de éxito: `expect_status` (por defecto: cualquier 2xx o 3xx final, siguiendo redirects), `timeout_ms` (por defecto 10.000);
  - estado: `state` (`unknown`, `up` o `down`), `slot` (minuto fijo dentro del intervalo, derivado del id al crearlo), `last_change_at`, `last_error`;
  - `created_at` y `disabled_at`.
- Tabla `monitor_incidents`: `monitor_id`, `down_at`, `up_at`, `reason`. Es lo que va a usar el panel visual para calcular uptime.
- **[Mi decisión] Sin escrituras por chequeo.** A cada monitor le toca chequearse cuando `minuto_del_día % interval_minutes == slot`. Eso no se guarda: se calcula, y los slots quedan repartidos entre los minutos. Un chequeo que no cambia el estado no escribe nada en D1; solo los cambios de estado escriben (monitor, incidente, issue, entrega). Así los monitores casi no gastan del presupuesto de escrituras de 5.4.

**Ejecución:**
- **Un solo cron, cada minuto**, para no gastar los 5 crons de la cuenta. Hace los chequeos y, a las 03:17 UTC, la purga existente.
- **[Mi decisión] Presupuesto de pedidos por pasada.** El plan gratis permite 50 pedidos externos por ejecución, y cada redirect cuenta como uno. Una pasada lleva la cuenta y no pasa de 45; reserva 5 para entregas de webhook.
  - Toma los monitores cuyo turno es este minuto, hasta 20, y los chequea con hasta 6 en paralelo.
  - Los redirects se siguen a mano, máximo 3 saltos, y cada salto se descuenta.
- **Si falla, reintenta una vez** a los ~5 s en la misma pasada, si queda presupuesto. **[Mi decisión]** Si no queda, se guarda `suspect_at` (una escritura, solo ante una falla) y la pasada del minuto siguiente lo reintenta primero, antes que los turnos normales. Solo una falla confirmada cambia el estado a `down`.
- **Motivos de falla,** en `last_error` y en el aviso. **[Mi decisión] Clasificación best-effort:** `fetch` en Workers no expone tipos de error, así que se mapea lo que se pueda (mensaje de excepción, códigos 52x/530 de Cloudflare). Lo que no se reconoce queda como `connection`.
  - `dns` (no resuelve);
  - `tls` (certificado inválido);
  - `timeout`;
  - `connection`;
  - `http <código>`.
- **Al caer:**
  - crea o actualiza un issue `service = "uptime"`, `component = <name>`, `critical`, con mensaje estable `"<name> is down"` y el motivo en metadata;
  - abre un incidente;
  - emite `monitor.down`.
- **Al volver:**
  - marca el issue `resolved` con `resolved_by = "vigia-monitor"`;
  - cierra el incidente;
  - emite `monitor.up`.
  - Una caída posterior reabre ese mismo issue y suma `regression_count`. Las reglas de la fase 1 lo hacen solas.
- **Capacidad [Mi decisión]:** 20 por minuto, o sea 1.200 chequeos por hora: unos 300 monitores a 15 minutos, o 20 a 1 minuto.
  - La carga de un monitor es `60 / interval_minutes` chequeos por hora, y la suma de los activos no puede pasar de 1.200 (`MONITOR_CHECKS_PER_HOUR`).
  - Crear o editar un monitor que la pase responde 409 `monitor_capacity`, con la carga actual y cuánto liberar.
  - Al repartir slots, se elige el minuto con menos carga, así ningún minuto pasa de 20.
  - Así el hub nunca se atrasa, por más proyectos que se sumen: el límite se ve al agregar, no como avisos que no llegan.
  - `get_usage` muestra la carga de monitores.
- **Gestión:**
  - REST `/api/v1/projects/:slug/monitors`;
  - tools MCP `list_monitors`, `upsert_monitor` y `delete_monitor`, con `list_monitors` también para el read token;
  - instalador `add --url` y `monitor add/list/remove`.
- `get_issue` ya muestra los monitores (los issues `uptime`). Se suma `GET /api/v1/projects/:slug/monitors`, con estado, último error e incidentes recientes.
- **Migración de Matías:** sus monitores de UptimeFlare se recrean en Vigía, y los callbacks de UptimeFlare a Vigía se quitan para no duplicar avisos.
  - Los issues `uptime` viejos, creados por UptimeFlare, tienen otro fingerprint y quedarían abiertos para siempre.
  - Una migración los marca `resolved` con `resolved_by = "migration"`. **[Mi decisión]**

### 5.3 Errores del navegador sin servidor (sitios estáticos)

**Llave de navegador:**
- `vgb_` + 32 caracteres, una o más por proyecto, en la tabla `browser_keys`: `id`, `project_id`, `key_hash`, `allowed_origins` (lista), `created_at` y `revoked_at`.
- Formatos de origen:
  - exacto, `https://terrazamarina.com`;
  - comodín de subdominio, `https://*.terrazamarina.com` (no cubre el dominio desnudo);
  - `http://localhost:*` solo si se pide explícitamente.
- **La llave es pública por diseño.** Solo sirve para mandar errores de navegador de su proyecto.

**Endpoint `POST /api/v1/browser-events`:**
- La llave va en el cuerpo o en un header que no dispare preflight; `text/plain`, así `sendBeacon` funciona.
- Responde CORS solo a orígenes permitidos y rechaza otros orígenes con 403.
- El `Origin` lo puede falsificar un cliente que no sea un navegador. **La defensa real son los topes:** cada evento es "browser" (texto recortado, sin stack libre, presupuesto de navegador, tope de 30 issues nuevos por día y desborde) y cuenta para el presupuesto global.

**Script `v.js`:**
- Se sirve como **Static Asset** del Worker: gratis y sin consumir requests ni CPU aunque el sitio tenga mucho tráfico.
- Se usa con `<script src="https://<hub>/v.js" data-key="vgb_..." defer>`. Pesa menos de 3 KB, sin dependencias.
- Escucha `window` `error` y `unhandledrejection`.
- Filtra:
  - scripts de otro origen;
  - `Script error.`;
  - extensiones;
  - `ResizeObserver loop`;
  - duplicados (mismo mensaje y misma página, una vez por carga);
  - más de 5 por carga.
- Parsea hasta 10 frames del mismo origen a `{fn, file, line, col}` (opción A del diseño anterior). El hub los revalida con lista blanca y arma el stack.
- Manda la página (`path` sin query), el `release` si el sitio lo declara (`data-release`) y el `environment` (`data-env`, por defecto `production`).
- Nunca rompe el sitio: todo en `try/catch`, sin reintentos.
- **No le come las requests a la cuenta [Mi decisión]:**
  - cada beacon es una request al Worker, y las 100.000 diarias son de toda la cuenta;
  - máximo 5 envíos por carga de página;
  - si el hub responde 429 o 403, o un header `x-vigia-pause: <segundos>`, `v.js` deja de enviar durante ese tiempo (1 h por defecto), guardado en `localStorage`;
  - el hub manda pausa cuando el proyecto pasó su tope de navegador del día. Así un deploy roto en un sitio con mucho tráfico se apaga solo después de unos pocos envíos por visitante.
- **Riesgo aceptado:** alguien que falsifique la llave desde fuera de un navegador puede gastar requests de la cuenta. Es el mismo riesgo que tiene cualquier endpoint público en Workers. Se documenta en `SECURITY.md`, y la mitigación es revocar la llave y crear otra.

Las apps con servidor (Next) siguen usando su ruta same-origin `/api/client-error`. Pueden usar `v.js` también si se quiere evitar la ruta. **[Builder]** Si la guía ofrece las dos variantes.

### 5.4 Muchos proyectos sin pasarse del plan gratis

**Presupuesto global del hub** (todos los proyectos juntos):
- `HUB_DAILY_EVENTS`, por defecto 5.000 eventos aceptados por día UTC, configurable. Sale de la cuenta de escrituras: una ingesta cuesta unas 10–12 filas escritas con sus índices, y la purga se reserva 20.000 por día. **[Builder]** Medir el costo real con `meta.rows_written` y ajustar el valor por defecto, dejando margen de al menos 20 %.
- El tope por proyecto sigue (2.000 por día), así un proyecto no se come más del 40 %.
- **Al llegar al presupuesto global:** los eventos se rechazan con 429 `hub_budget_exceeded`, como el tope diario por proyecto.
  - **Excepción:** un evento de servidor cuyo fingerprint no tiene issue y es severidad ≥ `error` igual crea su issue y avisa. Sin guardar la fila del evento, y con un tope propio de 200 por día en todo el hub. Así un problema nuevo nunca se pierde.
    - **[Mi decisión]** La excepción vale también para los topes por proyecto (diario y por minuto).
    - Los eventos de navegador no la tienen: ya tienen su desborde, que crea un único issue y avisa una vez.
    - Hoy `ingestEvents` rechaza antes de escribir. La excepción necesita ver qué fingerprints son nuevos antes de decidir, con una sola consulta por request, como hace `capBrowserIssues`.
  - Los issues de monitores los escribe el cron directamente: no pasan por la ingesta ni por sus presupuestos.
  - `hub.budget` avisa una vez por día.
- **Espacio en D1** (backlog #10):
  - tope diario de **100 issues nuevos de servidor por proyecto**, con issue de desborde "Too many new issues today" (el mismo mecanismo que el de navegador);
  - `title` cortado a 300 caracteres;
  - `sample` solo mientras el proyecto está bajo su presupuesto de bytes del día;
  - con esto y la retención de 90 días, el peor caso queda acotado. **[Builder]** Documentar la cuenta en `config.ts`.
- **Lecturas y CPU:** las consultas de listado ya usan índices. El cron de monitores chequea 20 por minuto como máximo. `v.js` es estático.
- **`GET /api/v1/usage` y tool `get_usage`:** consumo del día (eventos, presupuesto global y por proyecto, entregas, monitores atrasados). Así un agente o el desarrollador ve cuánto margen queda.

### 5.5 Instalador `create-vigia`

Paquete npm `create-vigia`, en el mismo repo (`packages/create-vigia/`), en TypeScript compilado a JS para Node ≥ 20. Usa `wrangler` del desarrollador vía `npx`.

| Comando | Qué hace |
|---|---|
| `npx create-vigia` (init) | Verifica `wrangler login`; clona o descarga la versión publicada del hub; crea la base D1; escribe la configuración **local** (no commiteada): `database_id`, nombre del Worker y `PUBLIC_URL` después del primer deploy; genera los tokens admin y de lectura en `~/.config/vigia/<hub>/` (modo 600) y los carga como secretos; aplica las migraciones y despliega. Imprime la URL del hub, la configuración MCP para agentes (Claude Code, Codex, Hermes) y el próximo paso (`add`). |
| `create-vigia add <slug> --url <u> [--url <u2>…] [--interval 15] [--static]` | Crea el proyecto y su token de ingesta (guardado en `~/.config/vigia/<hub>/projects/<slug>`). Crea un monitor por URL (nombre derivado del host y la ruta). Si detecta un sitio estático (Astro, Vite o HTML sin servidor; o `--static`), crea una llave de navegador con los orígenes de las URLs e imprime el `<script>`. Si detecta Next, Node o Supabase, imprime el mensaje para el agente de código (`Integrate Vigía in this project: <hub>/integrate.md`) y los comandos para cargar el token en el hosting (p. ej. `vercel env add`). |
| `create-vigia check <slug>` | Manda un evento de prueba, confirma que se guardó, chequea los monitores ya y dispara `test_webhook`. |
| `create-vigia webhook add <url> [--project] [--events]` / `webhook list` / `webhook test` | Destinos de aviso. |
| `create-vigia monitor add/list/remove` | Monitores sueltos, por ejemplo un subdominio nuevo. |
| `create-vigia update` | Actualiza el hub a la última versión: migraciones y deploy. |

**Detalles:**
- El instalador habla con el hub solo por la API REST, con el token admin local.
- Los mensajes son en inglés. Las salidas no muestran secretos, salvo los que se ven una sola vez al crearlos.
- **[Builder]** Si "descargar el hub" usa un tarball del release de GitHub o el propio paquete npm con el código del Worker adentro. Debe funcionar sin clonar el repo a mano.
- Publicar en npm es una acción externa: la primera publicación la confirma Matías, con su cuenta.

### 5.6 Repo público y limpieza

**Fuera del repo:**
- `PUBLIC_URL`, `database_id` y el nombre del Worker personal de `wrangler.jsonc`. El repo trae una plantilla que el instalador completa en un archivo local ignorado.
- `docs/backlog.md`, `docs/research/`, `docs/handoff-linux.md` y los specs y planes con datos de Matías se mudan a un repo privado `MatiasPC/vigia-internal`. **[Mi decisión]**
- Los tests que hoy leen `PUBLIC_URL` de `wrangler.jsonc` pasan a usar un valor de prueba.

**Historial:**
- Se reescribe (p. ej. con `git filter-repo`) para quitar `docs/` y los valores personales de todos los commits, antes de hacer público el repo.
- **Requiere confirmación de Matías** en el momento: no tiene vuelta atrás.
- Antes de publicar, un escaneo de secretos y de los dominios y slugs de sus proyectos tiene que dar vacío.

**En el repo:** README corto (ya existe), `LICENSE` MIT, `SECURITY.md` breve (cómo reportar y qué protege) y `CONTRIBUTING.md` mínimo (tests, estilo).

### 5.7 Integración de los proyectos de Matías

| Proyecto | Stack | Errores | Monitores (a confirmar con su config) |
|---|---|---|---|
| turnos-medicos | Next 16 + Supabase edge, Vercel | Ya integrado. Completar captura de servidor (`onRequestError`, 6a de la guía) y de navegador (5.1 del diseño anterior / `v.js`). | Los de UptimeFlare: `www.essenza.cc` `/`, `/login`, `/api/health`. Ojo: `essenza.cc` sin `www` no resuelve; el monitor lo va a marcar caído hasta que se arregle el DNS. |
| adp | Next 16 + Supabase, Vercel | Integración completa con la guía (servidor + navegador). | Dominio de producción y subdominios: relevar del proyecto de Vercel. |
| crm-opting | Next 15.5 + Supabase, Vercel | Igual que adp. | Ídem. |
| terraza-marina | Astro estático, Cloudflare (`terrazamarina.com`) | `v.js` + llave de navegador. | `terrazamarina.com` y los subdominios que tenga. |

- Cada proyecto se integra en su repo con un PR, nunca sobre `main` directo.
- Los deploys de esos proyectos los confirma Matías.
- El webhook a Hermes se crea cuando Matías tenga la URL pública de Hermes. Hasta entonces, las pruebas de aviso usan un receptor local que verifica la firma.

### 5.8 Para agentes

- Tools MCP nuevas espejo de REST:
  - webhooks (admin);
  - monitores (`list_monitors` también para lectura);
  - llaves de navegador `create_browser_key` y `revoke_browser_key` (admin);
  - `get_usage` (lectura).
- La guía `integrate.md` se reorganiza por tipo de proyecto:
  - Next.js (servidor + navegador);
  - sitio estático (`v.js`);
  - Supabase edge functions;
  - Node genérico.
  
  Cada receta termina con `check`.
- `llms.txt` y la skill reflejan lo nuevo. La regla de texto no confiable sigue igual.

## 6. Fases

1. **Limpieza para público:** configuración por plantilla, tests sin `PUBLIC_URL` real, `docs/` a `vigia-internal`. El historial se reescribe con OK, al final de la fase 6, antes de publicar.
2. **Presupuesto global, tope de issues y `get_usage`.**
3. **Monitores integrados:** tablas, cron por minuto, avisos internos, issues `uptime`.
4. **Webhooks:** Standard Webhooks, entregas, dedupe y topes, `test_webhook`.
5. **Llave de navegador + `v.js`** como Static Asset.
6. **Instalador `create-vigia`** (init, add, check, webhook, monitor, update) y publicación en npm, con OK. Repo público, con OK.
7. **Proyectos de Matías:** migrar su hub (migraciones aditivas), monitores (y apagar los callbacks de UptimeFlare), integrar los 4 proyectos, y webhook a Hermes cuando esté.

Cada fase cierra con tests verdes y deploy al hub de Matías.

## 7. Criterios de aceptación

1. **Instalación limpia:** en una cuenta de Cloudflare sin nada, `npx create-vigia` deja un hub andando. `add` + `check` de un sitio estático de prueba da un error recibido, un monitor `up` y un webhook de prueba con firma válida (verificada con una librería de Standard Webhooks). Todo en menos de 15 minutos.
2. **Caída:** tirar un sitio de prueba da exactamente un `monitor.down` dentro de un intervalo más el reintento; levantarlo da un `monitor.up`, y el issue queda `resolved`.
3. **Subdominio:** un monitor sobre un host que no resuelve queda `down` con un motivo legible: `dns` si se puede distinguir, `connection` si no.
4. **Capacidad:** agregar un monitor que pase los 1.200 chequeos por hora responde 409. Ninguna pasada pasa de 45 pedidos externos.
5. **Sin spam:** 500 eventos iguales en producción dan un solo `issue.new`.
6. **Escala:** con 40 proyectos simulados en tormenta, el hub no pasa su presupuesto global. Los issues nuevos de severidad ≥ `error` y las caídas igual se avisan.
7. **Sitio estático:** un error en `terrazamarina.com` llega como issue con frames revalidados. Un POST con la llave desde otro origen recibe 403.
8. **Repo público:** el escaneo de secretos, URLs y slugs personales sobre todo el historial da vacío.
9. **Gratis:** la ingesta sigue ≤ 10 ms de CPU, y una pasada del cron con 20 monitores también.

## 8. Lo que queda librado al builder

- Nombres exactos de columnas, índices e ids.
- El valor final de `HUB_DAILY_EVENTS` tras medir.
- Estructura interna del instalador y cómo empaqueta el hub.
- Forma de los tests.
- Si la guía ofrece `v.js` también para apps con servidor.
