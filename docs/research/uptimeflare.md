# UptimeFlare para Vigía: investigación

Fecha: 2026-12-08. Fuente: repo `lyc8503/UptimeFlare` (rama `main`, leído vía API de GitHub: `deploy.tf`, `.github/workflows/deploy.yml`, `types/config.ts`, `uptime.config.full.ts`, `worker/src/index.ts`, `worker/src/util.ts`, `pages/api/data.ts`, `middleware.ts`) y wiki (`Quickstart`, `Configuration`, `Setup-notification`, `Fetch-data-in-JSON-format`, `Check-proxy-setup`, `Synchronize-updates-from-upstream`). Límites de CF: https://developers.cloudflare.com/workers/platform/limits/

## Resumen

- Se despliega por GitHub Actions + Terraform (provider CF v5) + wrangler. El resultado son 1 Worker con cron cada minuto, 1 proyecto de Pages, 1 D1 y 1 Durable Object. No usa KV desde 2026-01-03.
- El webhook nativo **no sirve tal cual** para Vigía: el único dato templateable es `$MSG`, un texto humano. Sí permite `Authorization: Bearer` y JSON propio, pero sin campos estructurados.
- Para mapear a `/api/v1/events` sin endpoint nuevo, usar el callback `onStatusChange` de `uptime.config.ts`. Es código TS con `fetch` y recibe monitor, `isUp`, tiempos y `reason`.
- Contra: el repo recibe commits pocos y espaciados (último 2026-10-21), tiene un CVE de config filtrada (arreglado 2026-03-04) y un issue abierto de SSRF en el proxy opcional.

## 1. Despliegue y free plan

Método oficial (wiki Quickstart):
1. Crear API token con la plantilla "Edit Cloudflare Workers" **más permiso D1 Edit**. Abrir antes la página de Workers del dashboard para que exista el subdominio workers.dev.
2. "Use this template" en GitHub (puede ser privado, ahí van los monitores).
3. Cargar el secret `CLOUDFLARE_API_TOKEN` en el repo.
4. Editar `uptime.config.ts`. Cada push a `main` dispara `deploy.yml`.

El workflow hace: `wrangler deploy --dry-run` del worker, `next-on-pages` de la página, `deploy/init_d1.py` (crea D1 y tablas), migración desde KV si hace falta, `terraform apply` (con `terraform import` previo porque no guarda state) y `wrangler pages deploy`.

Recursos creados (`deploy.tf`, `worker/wrangler.toml`):
- Worker `uptimeflare_worker`, con `compatibility_date 2025-04-02`.
- Cron `* * * * *` (1 trigger).
- D1 `uptimeflare_d1`, con réplicas de lectura en `auto`.
- Durable Object `RemoteChecker` (SQLite), para chequeos por región con `worker://`.
- Proyecto Pages `uptimeflare` (UI + `/api/data`) con binding a la misma D1.

Free plan (https://developers.cloudflare.com/workers/platform/limits/, y README: "up to 50 checks at 1-minute intervals"):
- Cron triggers: 5 por cuenta. Con Vigía son 2. Alcanza.
- Subrequests: 50 externos por invocación. Cada monitor es 1 fetch, más 1 por webhook o callback. Con 10-20 monitores sobra; el techo práctico ronda 45.
- Concurrencia: usa `p-limit(5)` por el tope de 6 conexiones simultáneas.
- CPU: 10 ms por invocación de cron. **Es el punto delicado.** `types/config.ts` comenta que "the CPULimitExceeded issue with 10+ monitors on free tier should be mitigated" por el formato compactado (medición del autor: 6,4 ms P50 y 8,9 ms P99 con 8 monitores y muchos incidentes). Con 10-20 monitores queda justo. Sin verificar con carga real; hay que medirlo con `wrangler tail` o los logs.
- Escrituras: el estado se guarda en D1 cada 3 min (`kvWriteCooldownMinutes`) o al cambiar un estado. Es poco frente a los límites de D1.
- Durable Objects en free: sí (SQLite). Sirve para `checkProxy: 'worker://weur'`.
- Pages es gratis. Un D1 más cuenta contra el cupo de bases de la cuenta (sin verificar el número actual).
- Issue #199 (2026-03): el cron de CF dejó de dispararse para todas las instancias un día. Fue un incidente de CF, no del proyecto.

## 2. Formato de config (`uptime.config.ts`)

Exporta `pageConfig`, `workerConfig` y `maintenances` (ver `uptime.config.full.ts` y `types/config.ts`). La config es TS, se compila dentro del bundle.

Campos de cada monitor:
- Obligatorios: `id` (único, mantiene historial), `name`, `method` (verbo HTTP o `TCP_PING`), `target` (URL o `host:puerto`).
- Opcionales: `tooltip`, `statusPageLink`, `hideLatencyChart`.
- `expectedCodes`: array de códigos, por defecto cualquier 2xx.
- `timeout`: en ms, por defecto 10000.
- `headers`, `body`.
- `responseKeyword` (debe aparecer) y `responseForbiddenKeyword` (no debe aparecer).
- `checkProxy`: `worker://<region>`, `globalping://<token>/` o `https://...`. `checkProxyFallback` hace que caiga a chequeo local.

Página (`PageConfig`): `title`, `links[]`, `group` (si se define, los monitores no listados quedan ocultos pero se siguen chequeando), `favicon`, `logo`, `customFooter`, `maintenances.upcomingColor`.

Otros:
- Mantenimientos: `MaintenanceConfig` con `monitors`, `title`, `body`, `start`, `end`, `color`. Durante un mantenimiento se suprimen las notificaciones de esos monitores.
- Protección con password: `workerConfig.passwordProtection: 'user:pass'`. Es HTTP Basic en `middleware.ts` y cubre página y `/api/data`.
- **Seguridad**: la config no debe ir en repo público si lleva tokens en `headers`. CVE-2026-29779 (versiones 2025-09-21 a 2026-03-04) exponía `uptime.config.ts` a clientes; se arregló el 2026-03-04.

## 3. Webhook y notificaciones

Código en `worker/src/util.ts` (`webhookNotify`, `formatAndNotify`, `templateWebhookPlayload`).

- Config: `notification.webhook` (uno o un array) con `url`, `method`, `headers` (libres, sirve `Authorization: Bearer`), `payloadType` (`param`, `json` o `x-www-form-urlencoded`), `payload` y `timeout` (default 5000 ms).
- **Única variable de plantilla: `$MSG`.** Se reemplaza solo si el valor de un campo es exactamente `'$MSG'`. No hay variables de monitor, estado, tiempos ni latencia.
- Texto de `$MSG`: `🔴 <name> is currently down. \nService is unavailable at <fecha>. \nIssue: <reason>`, `🔴 <name> is still down...` o `✅ <name> is up! \nThe service is up again after being down for N minutes.`
- Recuperación: sí notifica. Si hay `gracePeriod`, el UP solo se envía si antes se mandó el DOWN.
- `notification.gracePeriod` (minutos): manda el DOWN tras N chequeos fallidos seguidos. Sin definir, notifica de inmediato.
- `skipNotificationIds`, `skipErrorChangeNotification` (cambios de razón durante un incidente), `timeZone` (default `Etc/GMT`).
- Hay un issue abierto #233: `skipErrorChangeNotification` descarta el DOWN cuando se usa con `gracePeriod`. Evitar esa combinación.
- Callbacks `callbacks.onStatusChange(env, monitor, isUp, timeIncidentStart, timeNow, reason)` y `onIncident(...)` (este corre **cada minuto** mientras dura el incidente). Son TS libre con `fetch`; `onStatusChange` ignora el grace period y se llama al instante. Los errores se capturan y se loguean. La wiki advierte que bloquear mucho tiempo en un callback degrada todo el monitoreo.

## 4. API JSON de estado en vivo

`GET <pages-url>/api/data` (`pages/api/data.ts`, wiki "Fetch data in JSON format"):
```json
{ "up": 6, "down": 1, "updatedAt": 1719764731,
  "monitors": { "<id>": { "up": true, "latency": 65, "location": "SIN", "message": "OK" } },
  "maintenances": [] }
```
- Auth: ninguna propia. Si hay `passwordProtection`, exige Basic Auth. CORS abierto (`*`).
- Solo da el último estado y la última latencia por monitor. No da historial; la UI usa su propio estado en D1.
- También hay `/api/badge` (sin verificar su forma).

## 5. Mapeo a Vigía

Vigía acepta (`src/schemas.ts`, `EventIn`): `service`, `component`, `type` (`error` o `log`), `severity` (`info`, `warning`, `error`, `critical`), `message`, `stack`, `ref`, `environment`, `release`, `occurred_at` (ISO-8601) y `metadata` (objeto plano). Auth con `Authorization: Bearer vgi_...`.

**Opción A, webhook nativo (no recomendada).** Se puede enviar `{service:"uptime", component:"monitors", type:"error", severity:"critical", message:"$MSG"}` con el header Bearer. Pero queda un solo `component` fijo para todos los monitores, `message` multilínea con emoji, mismo `type`/`severity` para DOWN y UP (la recuperación aparecería como otro error) y sin `metadata`. Sirve solo como prueba rápida.

**Opción B, callback `onStatusChange` (recomendada, sin endpoint nuevo).** Ejemplo de mapeo:
- `service`: `"uptime"`.
- `component`: `monitor.id` (saneado a `[a-z0-9._:/-]`).
- Caída (`isUp=false`): `type:"error"`, `severity:"critical"` (o `error`), `message:"<name> caído: <reason>"`.
- Recuperación (`isUp=true`): `type:"log"`, `severity:"info"`, `message:"<name> recuperado tras N min"`.
- `occurred_at`: `new Date(timeNow*1000).toISOString()`.
- `environment`: `"production"`.
- `metadata`: `{ monitor_id, target, down_since: timeIncidentStart, duration_s, reason }`.
- El token `vgi_...` va como secret del Worker de UptimeFlare. En el `deploy.tf` no hay `secrets`, así que habría que agregarlo o ponerlo en la config (con repo privado). Sin verificar cómo exponer `env` extra en este despliegue por Terraform.
- Para respetar el grace period dentro del callback hay que implementarlo a mano (la wiki lo dice). Alternativa: webhook nativo con grace period para DOWN y callback solo para UP, aunque eso duplica avisos.
- Los grupos de error en Vigía se agrupan por fingerprint; el `message` de caída debería ser estable (sin timestamps) para que agrupe bien. Eso depende de `src/lib/fingerprint.ts` (no analizado).

**Opción C, endpoint dedicado en Vigía** (`POST /api/v1/uptime-webhook`). Solo hace falta si se quiere usar el webhook nativo sin código. Recibiría el body con `$MSG`, tendría que parsear el texto (frágil: emoji, idioma, formato) y derivar monitor y estado. No lo recomiendo; la B es más robusta.

## 6. Upgrades si se forkea

- Camino recomendado (wiki): en tu repo, Actions > "Upstream Sync" > Run workflow. Hace pull de upstream preservando `uptime.config.ts` y luego dispara el deploy. Si cambió el `.yml` de workflows hace falta un PAT con permisos `Workflows` y `Contents` (error `refusing to allow a GitHub App to create or update workflow`).
- Si se modifica código (no solo la config), el sync puede chocar. Conviene mantener los cambios solo en `uptime.config.ts`.
- Cambios incompatibles recientes: 2026-01-03 (KV a D1, el token necesita D1 Edit), 2025-10-15 (Apprise a webhook), 2025-05-01 (mantenimientos), 2025-04-13 (`checkLocationWorkerRoute` eliminado). Después de actualizar puede hacer falta ajustar la config.

## 7. Riesgos y mantenimiento

- Actividad (API de GitHub): 3.978 estrellas, licencia Apache-2.0, 37 issues abiertos. Último push 2026-10-21 (fix de footer). Antes: 2026-10-07, 2026-06-01, 2026-03-04 (fix de seguridad), 2026-02. El ritmo es de un puñado de commits por trimestre: mantenido pero lento. No hay releases con tag (`gh api .../releases` vacío); el versionado es por commit.
- PRs abiertos sin mergear hace semanas: #234 (monitores PUSH/heartbeat), #241, #240, #233, #221/#219 (lotes round-robin, útil si el CPU de 10 ms aprieta), #212 (reintento antes de marcar caído).
- Issue #242 (2026-12-07): el proxy opcional `proxy/api/index.js` es un relay SSRF sin autenticación. **Solo afecta si se despliega ese proxy** (Vercel o VPS); no aplica a `worker://`.
- Issue #228/#229: `TCP_PING` con puerto 443 explícito se parsea como puerto 0. Para HTTPS usar monitores HTTP.
- Issue #240 propone sacar de los logs los secretos del webhook: hoy `webhookNotify` loguea URL, headers y body completos (`Webhook finalized parameters...`), así que **el Bearer token del webhook queda en los logs del Worker**. Con `observability` activa en `deploy.tf` esos logs se guardan en CF. Otra razón para preferir el callback (donde se controla qué se loguea).
- Dependencia de Terraform + GitHub Actions + token con permisos amplios (Workers y D1 Edit) guardado en GitHub.
- No tiene chequeo de certificado SSL (en su TODO sin hacer) ni heartbeats propios (PR #234 abierta).
- No se verificó nada corriendo localmente ni desplegando; todo sale de lectura de código y docs.
