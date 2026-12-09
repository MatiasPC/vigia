# Vigía · Fase 1 (issues con ciclo de vida + migración + lecturas) · Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cada fingerprint pasa a ser un *issue* con estado (`open`/`resolved`/`ignored`), conteos, releases, regresiones y una muestra del último evento, creado y actualizado en el mismo batch atómico de la ingesta; los agentes lo leen con `GET /api/v1/issues`, `GET /api/v1/issues/:id` y las tools MCP `list_issues` / `get_issue`.

**Architecture:** Nueva tabla `issues` (migración 0003, con backfill desde `event_counters`). `storeEvents` agrega un `INSERT … ON CONFLICT DO UPDATE` por fingerprint al batch existente; las reglas de regresión e ignorado vencido se evalúan en SQL contra la fila vieja (no hay lectura JS entre sentencias de un batch). Un tope diario manda los issues nuevos de navegador que sobran a un único issue de desborde. Lecturas en `services/issues.ts`, expuestas por REST y MCP (una implementación, dos caras).

**Tech Stack:** TypeScript 6, Hono 4.13, zod 4.6, D1 (SQLite), `@modelcontextprotocol/server` 2.3, vitest 4.1 + `@cloudflare/vitest-plugin`.

**Spec:** `docs/superpowers/specs/2026-12-09-vigia-paridad-sentry-design.md` (secciones 5.2, 5.4, 5.8.1, 5.8.4, 5.8.5). Executors read both.

## Global Constraints

- Repo `~/Documents/solvi-projects/vigia`, rama `feat/issues` creada desde `feat/phase-1`. El working tree tiene un cambio previo sin commitear en `src/lib/invisible.ts` y `test/boundary.test.ts`: **no stagearlo** (siempre `git add <paths explícitos>`). Commits terminan con `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Código, identificadores, comentarios y textos de la API en inglés. Única excepción en esta fase: el título del issue de desborde, `"Desborde de errores del navegador"` (texto del spec).
- Cambios aditivos: la API, las tools MCP y los tests existentes siguen funcionando. Cierre de cada task: `npm test` y `npm run typecheck` verdes.
- $0: sin bindings ni servicios nuevos. Escrituras nuevas: una fila de `issues` por fingerprint por request de ingesta, nada por evento.
- Timestamps ISO-8601 UTC con ms (`toISOString()`), comparados como texto. Ids nuevos `iss_` + 32 hex con `newId("iss")`.
- Toda lectura que devuelve texto de issues o eventos lleva `NOTICE` primero (`withNotice`). Las rutas GET y las tools de lectura aceptan el read token (`vgr_`).
- Constantes nuevas en `src/config.ts`, una por línea: `ISSUE_RETENTION_DAYS = 90`, `ISSUE_SAMPLE_MAX_BYTES = 2048`, `ISSUE_SAMPLE_STACK_LINES = 10`, `BROWSER_NEW_ISSUES_PER_DAY = 30`; `PURGE_MAX_CHUNKS_PER_RUN` pasa de 30 a 40 (10 sentencias por paso con 4 pasos; < 50 queries por invocación).
- Producción (migración `--remote` y deploy) solo con el OK de Matías.

## Review Focus

- **Proyecto sin releases:** después de resolver, un evento nuevo *sin* `release` tiene que reabrir (un `null` nunca cuenta como "mismo release"). → test en Task 3.
- **Evento atrasado:** un evento con `occurred_at` anterior a `resolved_at` que llega después no reabre ni pisa `last_release`. → test en Task 3.
- **Batch mezclado y muestreo:** un batch con varios fingerprints y horas, y más de 20 eventos iguales en una hora (filas no guardadas), suma en `event_count` *todos* los aceptados y no corre los `ids` de la respuesta. → test en Task 2.
- **Spam del navegador:** 40 mensajes distintos de navegador en un día dejan ≤ 30 issues de navegador + 1 de desborde; los eventos de servidor no se ven afectados por el tope. → test en Task 4.
- **Muestra gigante:** stack de 16 KB con líneas largas + metadata de 4 KB → `sample` ≤ 2048 bytes y conserva `last_event_id` y `release`. → test en Task 2.

---

### Task 1: Tabla `issues` + backfill desde contadores

**Files:**
- Create: `migrations/0003_issues.sql`
- Modify: `src/lib/tokens.ts` (`newId` acepta `"iss"`), `test/helpers.ts` (`TABLES_CHILDREN_FIRST` empieza con `"issues"`)
- Test: `test/issues-migration.test.ts`

**Interfaces:**
- Produces: tabla `issues` (DDL abajo); `newId("iss")`.

- [ ] **Step 1: Escribir la migración (DDL fijo):**

```sql
CREATE TABLE issues (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  environment TEXT,
  service TEXT NOT NULL,
  component TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  severity_rank INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
  source TEXT NOT NULL DEFAULT 'server',          -- 'browser' | 'server', from the first event
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  first_release TEXT,
  last_release TEXT,                              -- release of the event with the latest occurred_at that had one
  event_count INTEGER NOT NULL,
  regressed_at TEXT,
  regression_count INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT, resolved_by TEXT, resolution TEXT, resolved_release TEXT,
  ignored_reason TEXT, ignored_until TEXT,
  claimed_by TEXT, claim_expires_at TEXT,
  last_notified TEXT NOT NULL DEFAULT '{}',
  sample TEXT,                                    -- JSON IssueSample, <= ISSUE_SAMPLE_MAX_BYTES
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, fingerprint)
);
CREATE INDEX issues_project_last_seen ON issues (project_id, last_seen);
CREATE INDEX issues_project_created ON issues (project_id, created_at);
```

Después, en el mismo archivo, **una** sentencia `INSERT INTO issues (...) SELECT ... FROM event_counters ... GROUP BY project_id, fingerprint` (el test la encuentra por empezar con `INSERT INTO issues`). Semántica por fingerprint: `id` = `'iss_' || lower(hex(randomblob(16)))`; `service`, `component`, `type`, `environment` y `title` (= `message`) de la fila de contador con la `hour` más alta; `severity_rank` = MAX; `first_seen` = MIN(`first_at`); `last_seen` = MAX(`last_at`); `event_count` = SUM(`count`); `status` = `'open'`; `source` = `'browser'` si existe un evento de ese fingerprint con `json_extract(metadata,'$.origin') = 'client-error'` (con `json_valid`), si no `'server'`; `first_release` / `last_release` = release no nulo del evento más viejo / más nuevo de ese fingerprint en `events` (NULL si no hay); `sample` NULL; `created_at` = `first_seen` (así nada migrado sale como "nuevo"); `updated_at` = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`.

- [ ] **Step 2: Test que falla** — `test/issues-migration.test.ts`, `it("backfills one open issue per counted fingerprint")`: borra `issues`, inserta 3 filas de `event_counters` para el fingerprint `fa` (horas `…T08`, `…T09`, `…T10`, counts 2/3/4, mensajes `"old"`/`"old"`/`"latest"`, severity_rank 3/4/3) y 1 para `fb`, más dos eventos de `fa` con releases `"r1"` (más viejo) y `"r2"`, uno con metadata `{"origin":"client-error"}`. Corre la sentencia (`env.TEST_MIGRATIONS.find(m => m.name.startsWith("0003")).queries.find(q => q.trim().startsWith("INSERT INTO issues"))`). Afirma para `fa`: `id` matchea `/^iss_[0-9a-f]{32}$/`, `status "open"`, `event_count 9`, `severity_rank 4`, `title "latest"`, `first_release "r1"`, `last_release "r2"`, `source "browser"`, `created_at === first_seen`, `sample null`; para `fb`: `source "server"`, releases null. Segundo test: `it("creates the issues table on an empty database")` — `SELECT COUNT(*) FROM issues` = 0 sin error.
- [ ] **Step 3:** `npx vitest run test/issues-migration.test.ts` → FAIL (no existe la tabla / la sentencia).
- [ ] **Step 4:** Implementar migración, `newId("iss")`, `resetDb`.
- [ ] **Step 5:** `npm test` → PASS (toda la suite).
- [ ] **Step 6: Commit** `feat(issues): issues table and backfill from event counters`.

---

### Task 2: La ingesta crea y actualiza issues (conteos, releases, muestra)

**Files:**
- Create: `src/services/issue-upsert.ts`
- Modify: `src/services/ingest.ts` (`Prepared` suma `browser: boolean` y `overflow: boolean`; `storeEvents` agrega las sentencias al batch)
- Test: `test/issues-ingest.test.ts`

**Interfaces:**
- Consumes: tabla `issues` (Task 1); `normalizeMessage` de `src/lib/fingerprint.ts`.
- Produces:
  - `export interface IssueSample { last_event_id: string; ref: string; occurred_at: string; release: string | null; environment: string | null; stack_head: string | null; metadata: Record<string, unknown>; truncated?: true }`
  - `export function buildSample(e: IssueEvent): string` — JSON ≤ `ISSUE_SAMPLE_MAX_BYTES` bytes UTF-8.
  - `export interface IssueEvent` = los campos de `Prepared` que usa (`id, ref, service, component, type, severity, message, stack, environment, release, metadata` (JSON string), `occurredAt, fingerprint, browser, overflow`). `Prepared` lo satisface estructuralmente.
  - `export function issueUpsertStmts(db: D1Database, projectId: string, events: IssueEvent[], nowIso: string): D1PreparedStatement[]` — una sentencia por fingerprint, en orden de primera aparición.

- [ ] **Step 1: Tests que fallan** en `test/issues-ingest.test.ts` (reusar el patrón `mkProject`/`seed` de `test/queries.test.ts`; leer filas con `env.DB.prepare("SELECT * FROM issues ...")`):
  - `it("creates an open issue on a new fingerprint")`: un evento `{service:"bot",component:"send",type:"error",message:"timeout after 30 ms",release:"r1",environment:"production"}` → 1 fila: `status "open"`, `title "timeout after <n> ms"`, `event_count 1`, `severity_rank 3`, `first_release "r1"`, `last_release "r1"`, `environment "production"`, `source "server"`, `regression_count 0`, `created_at` = `updated_at`, `first_seen` = `last_seen` = `occurred_at` del evento.
  - `it("updates counts, severity, seen times and releases")`: segundo request con dos eventos del mismo fingerprint (uno `severity:"critical"`, `release:"r2"`, `occurred_at` más nuevo; otro con `occurred_at` más viejo que el primero y `release:"r0"`) → `event_count 3`, `severity_rank 4`, `first_seen` = el más viejo, `first_release "r0"`, `last_release "r2"`, un solo `id` (no cambió).
  - `it("counts every accepted event, stored or not, without shifting ids")` *(Review Focus)*: un batch de 25 eventos iguales + 1 distinto en otra hora → issue del primero `event_count 25`, del segundo `1`; la respuesta trae `ids.length 26`, 20 no nulos para el primero y el distinto no nulo.
  - `it("keeps a bounded sample of the latest event")` *(Review Focus)*: evento con stack de 16000 chars en líneas de 2000 y metadata de ~4 KB (`{k1..k13: "x".repeat(300)}`) → `new TextEncoder().encode(sample).length <= 2048`; `JSON.parse(sample)` tiene `last_event_id` = `ids[0]`, `release` del evento, `truncated: true`, `stack_head` ≤ 10 líneas.
  - `it("hub events create issues too")`: `POST /api/v1/projects/adp/test-event` → hay un issue `service "vigia"`, `component "connection-test"`.
- [ ] **Step 2:** `npx vitest run test/issues-ingest.test.ts` → FAIL.
- [ ] **Step 3: Implementar `buildSample`** — muestra del evento: `stack_head` = primeras `ISSUE_SAMPLE_STACK_LINES` líneas del stack; metadata parseada. Si el JSON pasa el tope: primero `metadata = {}` y `truncated: true`; si aún pasa, recortar `stack_head` a los bytes que quedan (por chars, recortando hasta que entre).
- [ ] **Step 4: Implementar `issueUpsertStmts`** — agrupa por fingerprint; dentro del grupo, ordena estable por `occurredAt`. Valores del INSERT: `title` = `normalizeMessage(último.message)` (si `overflow`: `BROWSER_OVERFLOW_TITLE`, Task 4), `service`/`component`/`type`/`environment` del primer evento (overflow: `"vigia"` / `"browser-overflow"`), `severity_rank` = máximo del grupo, `source` = `browser` del primero ? `'browser'` : `'server'`, `first_seen`/`last_seen` = min/max `occurredAt`, `first_release`/`last_release` = primer/último release no nulo en orden de tiempo, `event_count` = tamaño del grupo, `sample` = `buildSample(último)`. SQL (esta forma; Task 3 agrega las reglas de estado en el mismo `DO UPDATE`). En el `DO UPDATE SET` de SQLite las columnas sin calificar son las de la fila **vieja**, para todas las expresiones:

```sql
INSERT INTO issues (id, project_id, fingerprint, environment, service, component, type, title, severity_rank, source,
  first_seen, last_seen, first_release, last_release, event_count, sample, created_at, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?17)
ON CONFLICT (project_id, fingerprint) DO UPDATE SET
  severity_rank = MAX(severity_rank, excluded.severity_rank),
  title = excluded.title,
  first_release = CASE WHEN excluded.first_seen < first_seen THEN COALESCE(excluded.first_release, first_release)
                       ELSE COALESCE(first_release, excluded.first_release) END,
  last_release = CASE WHEN excluded.last_seen >= last_seen THEN COALESCE(excluded.last_release, last_release) ELSE last_release END,
  sample = CASE WHEN excluded.last_seen >= last_seen THEN excluded.sample ELSE sample END,
  first_seen = MIN(first_seen, excluded.first_seen),
  last_seen = MAX(last_seen, excluded.last_seen),
  event_count = event_count + excluded.event_count,
  updated_at = ?17
```

- [ ] **Step 5: Enchufar en `storeEvents`** — batch = `[...counterStmts, ...insertStmts, storedBytesStmt, ...issueUpsertStmts(db, project.id, prepared, nowIso), ...ensureComponentStmts(...)]` (los resultados de los inserts siguen en `counterStmts.length + i`). `prepare` setea `browser` y `overflow: false`.
- [ ] **Step 6:** `npm test` → PASS.
- [ ] **Step 7: Commit** `feat(issues): ingest upserts one issue per fingerprint in the same batch`.

---

### Task 3: Reglas de ciclo de vida en la ingesta (regresión, deploy viejo, ignorado vencido)

**Files:**
- Modify: `src/services/issue-upsert.ts`
- Test: `test/issues-ingest.test.ts`

**Interfaces:**
- Consumes: `issueUpsertStmts` (Task 2).
- Produces: el mismo `issueUpsertStmts`, con un parámetro más ligado: `?18` = JSON `[[occurredAt, release|null], …]` de los eventos del grupo.

Reglas (spec 5.2 y 5.8.5). Sea `REGRESSES` = `?17 > issues.resolved_at AND EXISTS (SELECT 1 FROM json_each(?18) j WHERE json_extract(j.value,'$[0]') > issues.resolved_at AND NOT (json_extract(j.value,'$[1]') IS NOT NULL AND json_extract(j.value,'$[1]') = issues.last_release))` — un fragmento SQL definido una vez en TS e interpolado. Agregar al `DO UPDATE SET`:

```sql
status = CASE
  WHEN status = 'resolved' AND (REGRESSES) THEN 'open'
  WHEN status = 'ignored' AND ignored_until IS NOT NULL AND ignored_until <= ?17 THEN 'open'
  ELSE status END,
regressed_at = CASE WHEN status = 'resolved' AND (REGRESSES) THEN ?17 ELSE regressed_at END,
regression_count = regression_count + CASE WHEN status = 'resolved' AND (REGRESSES) THEN 1 ELSE 0 END
```

Reabrir no borra `resolved_at`/`resolved_by`/`resolution` (describen la última resolución; `status` manda). El ignorado vencido no cuenta como regresión. Un ignorado vigente suma conteos y sigue `ignored`.

- [ ] **Step 1: Tests que fallan** (helper `resolve(fp, {at, lastRelease})` = `UPDATE issues SET status='resolved', resolved_at=?, resolved_by='test', last_release=? WHERE fingerprint=?`):
  - `it("reopens a resolved issue when it fails again")`: resuelto hace 1 h con `last_release "r1"`; llega evento `release "r2"` ahora → `status "open"`, `regression_count 1`, `regressed_at` ≥ inicio del test, `resolved_by "test"` sigue.
  - `it("an old deploy still running does not reopen")`: resuelto con `last_release "r1"`; evento ahora con `release "r1"` → sigue `resolved`, `event_count` +1, `regression_count 0`.
  - `it("an event without release reopens")` *(Review Focus)*: `last_release null` y evento sin release → `open`; también `last_release "r1"` y evento sin release → `open`.
  - `it("a late event from before the resolution does not reopen")` *(Review Focus)*: resuelto hace 1 h con `last_release "r1"`, `last_seen` = hace 30 min; llega evento con `occurred_at` hace 2 h y `release "r0"` → sigue `resolved`, `last_release "r1"`.
  - `it("a batch mixing a late and a new event reopens once")`: mismo setup, batch con el atrasado y uno nuevo → `open`, `regression_count 1`.
  - `it("ignored issues stay ignored and keep counting; expired ones reopen without regression")`: `ignored` sin `ignored_until` → sigue `ignored`, conteo +1; `ignored_until` en el pasado → `open`, `regression_count 0`, `regressed_at null`.
- [ ] **Step 2:** `npx vitest run test/issues-ingest.test.ts` → FAIL en los nuevos.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `feat(issues): regressions, old-deploy guard and ignore expiry at ingest`.

---

### Task 4: Tope de issues nuevos de navegador + issue de desborde

**Files:**
- Create: `src/services/browser-overflow.ts`
- Modify: `src/config.ts` (`BROWSER_NEW_ISSUES_PER_DAY`; mover `RESERVED_SERVICE = "vigia"` acá y re-exportarlo desde `ingest.ts` para no romper imports), `src/services/ingest.ts`, `src/services/issue-upsert.ts`
- Test: `test/issues-ingest.test.ts`

**Interfaces:**
- Consumes: `Prepared.browser`, `Prepared.overflow`, `fingerprint()`.
- Produces: `export const BROWSER_OVERFLOW_COMPONENT = "browser-overflow"`, `export const BROWSER_OVERFLOW_TITLE = "Desborde de errores del navegador"`, `export async function capBrowserIssues(db: D1Database, projectId: string, events: (IssueEvent & { fingerprint: string; overflow: boolean })[], now: Date): Promise<void>` — muta `fingerprint` y `overflow` de los eventos que exceden.

Algoritmo: si ningún evento es `browser`, no consulta nada. Si no, **una** consulta: cuántos issues `source='browser'` del proyecto tienen `created_at >= <hoy 00:00:00.000Z>` y cuáles de los fingerprints de navegador del request ya existen. `allowance = max(0, BROWSER_NEW_ISSUES_PER_DAY - hoy)`. Recorriendo los fingerprints de navegador desconocidos en orden de aparición, los primeros `allowance` pasan; a los eventos del resto se les asigna el fingerprint de desborde = `fingerprint({projectId, environment: e.environment, service: RESERVED_SERVICE, component: BROWSER_OVERFLOW_COMPONENT, type: "error", message: BROWSER_OVERFLOW_TITLE})` y `overflow = true` (un issue de desborde por proyecto y environment; contadores y fila de evento usan ese fingerprint, el mensaje del evento no cambia). En `issueUpsertStmts`, un grupo con `overflow` usa service `"vigia"`, component `BROWSER_OVERFLOW_COMPONENT`, título `BROWSER_OVERFLOW_TITLE` y `source 'browser'`. Se llama en `storeEvents` entre `prepare` y el agrupado. Dos requests concurrentes pueden pasarse del tope por unos pocos: aceptado (comentarlo).

- [ ] **Step 1: Tests que fallan:**
  - `it("caps new browser issues per project and day, then overflows into one issue")` *(Review Focus)*: sembrar por SQL 25 issues `source='browser'` con `created_at` de hoy; mandar **un** batch de 10 eventos de navegador (≤ `BROWSER_RATE_LIMIT_PER_MINUTE` = 20) con mensajes distintos que no normalizan igual (`"bad thing " + palabra`, sin dígitos ni hex), `metadata:{origin:"client-error"}` → issues `source='browser'` con `component != 'browser-overflow'` = 30; exactamente 1 issue `component 'browser-overflow'`, `title "Desborde de errores del navegador"`, `event_count 5`; los 5 eventos que sobraron se guardaron con el fingerprint del desborde.
  - `it("an already known browser fingerprint keeps counting past the cap")`: con 30 issues de navegador hoy, un evento de un fingerprint de navegador ya existente suma a su issue, no al desborde.
  - `it("server events ignore the browser cap")`: con 30 issues de navegador hoy, un evento de servidor nuevo crea su issue.
  - `it("yesterday's browser issues do not count")`: 30 issues `source='browser'` con `created_at` de ayer → un evento de navegador nuevo crea su propio issue.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `feat(issues): daily cap on new browser issues with a single overflow issue`.

---

### Task 5: Retención de issues

**Files:**
- Modify: `src/config.ts` (`ISSUE_RETENTION_DAYS = 90`, `PURGE_MAX_CHUNKS_PER_RUN = 40` con el comentario actualizado), `src/services/retention.ts` (`PURGE_STEPS` suma `{ table: "issues", time: "t.last_seen", days: ISSUE_RETENTION_DAYS }` al final)
- Test: `test/retention.test.ts`

- [ ] **Step 1: Tests:** actualizar las listas de pasos esperadas (cuarto paso `issues`); nuevo `it("deletes issues not seen for 90 days")`: issues con `last_seen` hace 91 y 89 días → queda solo el de 89. Ajustar a 40 los asserts que dependan de `PURGE_MAX_CHUNKS_PER_RUN`.
- [ ] **Step 2:** FAIL → implementar → `npm test` PASS.
- [ ] **Step 3: Commit** `feat(issues): daily purge drops issues unseen for 90 days`.

---

### Task 6: `GET /api/v1/issues` (listado)

**Files:**
- Create: `src/services/issues.ts`, `src/routes/issues.ts`
- Modify: `src/schemas.ts` (`IssuesQuery`), `src/index.ts` (`app.route("/api/v1/issues", issueRoutes)`)
- Test: `test/issues-read.test.ts`

**Interfaces:**
- Consumes: tabla `issues`, `event_counters`, `parseWindow`, `hourBucket`, `severityFromRank`, `requireProjectRow`, `normalizeEventName`.
- Produces:
  - `IssuesQuery` (zod, con `.describe()` en cada campo como `GroupsQuery`): `project?`, `status?: "open"|"resolved"|"ignored"|"all"` (default `"open"`), `service?`, `component?`, `environment?`, `since?` (default `"24h"`; filtra `last_seen >= since` y define la ventana de conteo hasta ahora), `sort?: "last_seen"|"count"|"first_seen"` (default `"last_seen"`), `limit?` 1–100 (default 20).
  - `export interface IssueSummary { id; project; fingerprint; title; status; severity: Severity; service; component; environment: string|null; source: "browser"|"server"; count_in_window: number; count_prev_window: number; event_count: number; first_seen; last_seen; first_release: string|null; last_release: string|null; is_new: boolean; is_regression: boolean; regression_count: number; claim: { agent: string; expires_at: string } | null }`
  - `export async function listIssues(db: D1Database, q: IssuesQueryInput, now?: Date): Promise<{ window: { since: string; until: string; hours: number }; total: number; truncated: boolean; issues: IssueSummary[] }>`

Detalles: conteos de ventana desde `event_counters` igual que `listGroups` (ventana `[hourBucket(since), hourBucket(until)]`, previa de igual largo antes). `is_new` = `created_at >= since`; `is_regression` = `regressed_at >= since`; `claim` solo si `claimed_by` no es null y `claim_expires_at > now`. Orden: `last_seen DESC`, `count_in_window DESC, last_seen DESC`, `first_seen DESC`; desempate por `id`. `total` = filas que cumplen los filtros (antes del `LIMIT`, con `COUNT(*) OVER ()`); `truncated = total > limit`. Sin `project`, filtrar `project_id IN (SELECT id FROM projects)` como `listGroups`. Ruta: `GET /` con `requireAgent`, respuesta `withNotice(...)`.

- [ ] **Step 1: Tests que fallan:**
  - `it("lists open issues by default, newest first, with window counts")`: dos fingerprints con eventos de hace 30 h y hace 1 h (uno) y hace 2 h (otro), un tercero marcado `resolved` por SQL → con `?since=48h` vienen 2, ordenados por `last_seen`, `count_in_window`/`count_prev_window` correctos, `notice` primero; `?status=all` trae 3; `?status=resolved` trae 1.
  - `it("flags new and regressed issues in the window")`: uno creado hoy → `is_new true`; uno con `created_at` hace 3 días y `regressed_at` hace 1 h (por SQL) → `is_new false`, `is_regression true` con `since=24h`.
  - `it("filters by project, service, component, environment and sorts by count")`.
  - `it("shows only a live claim")`: `claimed_by 'hermes'` con vencimiento futuro → `claim {agent:"hermes", expires_at}`; vencido → `null`.
  - `it("reports total and truncated")`: 3 issues, `limit=2` → `total 3`, `truncated true`, 2 filas.
  - `it("accepts the read token and validates params")`: `vgr_` → 200; `?sort=nope` → 422 `invalid_field`; `?project=nope` → 404 `project_not_found`.
- [ ] **Step 2:** FAIL → implementar → `npm test` PASS.
- [ ] **Step 3: Commit** `feat(issues): GET /api/v1/issues`.

---

### Task 7: `GET /api/v1/issues/:id` (paquete de contexto)

**Files:**
- Modify: `src/services/issues.ts`, `src/routes/issues.ts`, `src/services/events.ts` (exportar `latestEventByFingerprint`)
- Test: `test/issues-read.test.ts`

**Interfaces:**
- Consumes: `IssueSummary` (Task 6), `toFull`/`COLUMNS` de `events.ts`, `IssueSample` (Task 2).
- Produces:
  - `export async function latestEventByFingerprint(db: D1Database, fingerprint: string): Promise<EventFull | null>` en `events.ts`.
  - `export interface IssueFull` = `IssueSummary` sin `count_in_window`, `count_prev_window`, `is_new`, `is_regression`, más `regressed_at, resolved_at, resolved_by, resolution, resolved_release, ignored_reason, ignored_until, created_at, updated_at` (todos `string | null` salvo los dos últimos).
  - `export async function getIssue(db: D1Database, id: string, now?: Date): Promise<{ issue: IssueFull; component: { description: string | null; paths: string[]; documented: boolean } | null; last_event: EventFull | null; sample: IssueSample | null; trend: { day: string; count: number }[]; monitors: { id: string; component: string; status: string; since: string | null; last_seen: string }[]; next_steps: string }>`

Detalles: `sample` solo cuando `last_event` es null (eventos purgados a los 14 días o issue migrado). `trend` = 14 días UTC terminando hoy, del más viejo al más nuevo, con ceros, sumando `event_counters` por `substr(hour,1,10)`. `monitors` = issues del mismo proyecto con `service = 'uptime'`, ordenados por `component`; `since` = `COALESCE(regressed_at, first_seen)` si `open`, `resolved_at` si `resolved`, null si `ignored`. 404 `issue_not_found` con hint `"Ids come from GET /api/v1/issues (MCP: list_issues)"`. `next_steps` (texto fijo, en `issues.ts` como `ISSUE_NEXT_STEPS`; la fase 2 lo reemplaza cuando existan claim/notas/resolve):

> "One issue groups every event with the same fingerprint. To investigate: read last_event (or sample, once events are purged after 14 days), open component.paths in the repo, and list more occurrences with GET /api/v1/events?fingerprint=<fingerprint> (MCP: list_events). Claiming, notes and resolving are not available yet: report what you find to the human."

- [ ] **Step 1: Tests que fallan:**
  - `it("returns the context pack of an issue")`: catálogo `upsert_components` con `paths:["lib/bot.ts"]`; dos eventos del fingerprint (uno con stack) → `notice` primero, `issue.id`, `component.paths ["lib/bot.ts"]`, `last_event.id` = el más nuevo con `stack`, `sample null`, `trend.length 14` con el último día = 2 y el resto 0 (contar del día de hoy UTC), `next_steps` = `ISSUE_NEXT_STEPS`.
  - `it("falls back to the sample once events are purged")`: borrar `events` por SQL → `last_event null`, `sample.last_event_id` = id del último evento.
  - `it("lists the project's uptime issues as monitors")`: un issue `service 'uptime'` abierto y otro `resolved` por SQL → `monitors` con `since` según la regla.
  - `it("404s an unknown id")` → `issue_not_found`.
- [ ] **Step 2:** FAIL → implementar → `npm test` PASS.
- [ ] **Step 3: Commit** `feat(issues): GET /api/v1/issues/:id context pack`.

---

### Task 8: MCP, OpenAPI y documentación para agentes

**Files:**
- Modify: `src/mcp/tools.ts`, `src/openapi.ts`, `content/llms.txt`, `skills/vigia/SKILL.md`
- Test: `test/mcp.test.ts`, `test/docs.test.ts`

**Interfaces:**
- Consumes: `IssuesQuery`, `listIssues`, `getIssue`.
- Produces: tools `list_issues` (input `IssuesQuery`) y `get_issue` (input `{ id }`), ambas en `READ_TOOLS`, `readOnlyHint: true`, resultado `withNotice(...)`.

Descripciones (texto fijo):
- `list_issues`: `` `Start here to see what is failing. Lists issues: one per distinct error (fingerprint), with status (open, resolved, ignored), severity, counts in the window and the previous one, is_new, is_regression and any live claim. Defaults: status 'open', since '24h'; for every open issue regardless of age pass since '90d'. Example: project 'turnos-medicos', status 'open', since '7d'. ${UNTRUSTED_EVENT_TEXT}` ``
- `get_issue`: `` `Returns everything needed to work on one issue without asking again: the issue with its releases and regressions, the component's catalog entry and source paths, the latest event in full (or a stored sample once events are purged), a 14-day daily trend, the project's uptime monitors and next_steps. Use after list_issues. Example: id 'iss_...'. ${UNTRUSTED_EVENT_TEXT}` ``
- `list_events`, `get_event` y `list_event_groups`: agregar al principio `"To triage, start with list_issues. "`.

OpenAPI: paths `/api/v1/issues` (GET, `queryParams(IssuesQuery)`, `security: agent`) y `/api/v1/issues/{id}` (GET, 404 `issue_not_found`). llms.txt: dos líneas REST (`GET /api/v1/issues (agent): …`, `GET /api/v1/issues/{id} (agent): …`) y los dos nombres en "MCP tools". SKILL.md línea 19: empezar por `list_issues` / `get_issue`, eventos como detalle.

- [ ] **Step 1: Tests que fallan:** `mcp.test.ts`: `ALL_TOOLS` y `READ_TOOL_NAMES` suman `get_issue` y `list_issues`; `it("list_issues and get_issue mirror REST")`: sembrar un evento, `callTool("list_issues",{since:"1h"})` = cuerpo de `GET /api/v1/issues?since=1h` (sin `window`, que depende del reloj: comparar `issues`), `get_issue` con ese id = `GET /api/v1/issues/:id`; una sesión `vgr_` ve ambas. `docs.test.ts`: paths nuevos en `openapi.json`; `llms.txt` contiene `/api/v1/issues` y `list_issues`; descripciones de `list_issues`/`get_issue` contienen `UNTRUSTED_EVENT_TEXT`.
- [ ] **Step 2:** FAIL → implementar → `npm test` y `npm run typecheck` PASS.
- [ ] **Step 3: Commit** `feat(issues): list_issues and get_issue MCP tools, OpenAPI and agent docs`.

---

### Task 9: Producción (con OK de Matías)

- [ ] **Step 1:** Mostrar a Matías qué se hace y pedir OK: `npx wrangler d1 migrations apply vigia --remote` (crea `issues` y la llena desde los contadores de 90 días) y `npm run deploy`.
- [ ] **Step 2:** Con OK, correr ambos. Esperado: migración `0003_issues.sql` aplicada; deploy con la URL del Worker.
- [ ] **Step 3: Verificar contra el hub desplegado:**
  - `npx wrangler d1 execute vigia --remote --command "SELECT status, COUNT(*) n, SUM(event_count) c FROM issues GROUP BY status"` → solo `open`, con filas si había contadores.
  - `curl -s https://vigia.matiasperaltacharro.workers.dev/api/v1/openapi.json | grep -c /api/v1/issues` ≥ 2.
  - MCP `send_test_event` a `vigia-sandbox`, después `GET /api/v1/issues?project=vigia-sandbox&status=all&since=1h` con el token de agente → aparece el issue `vigia/connection-test`.
  - CPU (criterio 7.7): `npx wrangler tail vigia --format json` durante un `send_test_event`; `cpuTime` de la ingesta ≤ 10 ms.
- [ ] **Step 4:** Actualizar la memoria `vigia-current-state` (fase 1 hecha, siguiente: plan de fase 2).

---

## Fases siguientes (un plan propio cada una, al arrancarla)

Lo que la fase 1 deja listo y lo que cada fase agrega:

2. **Coordinación:** tabla `issue_notes` (borrado junto con su issue en la purga), `notes_count` en `IssueSummary` y notas en `get_issue`; endpoints claim/resolve/ignore/reopen sobre las columnas que ya existen (`resolve` setea `resolved_at` con `toISOString()`, que es lo que compara la regla de regresión); token `vgt_` (`AGENT_TRIAGE_TOKEN`) como tercer `AgentScope`; reemplazar `ISSUE_NEXT_STEPS`.
3. **Digest** sobre `issues` (`created_at` para "nuevo", `regressed_at`, pico desde `event_counters`), `environment` por defecto `production`; cierre por `metadata.resolves` (un evento con `resolves` no crea issue: requiere un desvío antes de `issueUpsertStmts`); cambio en `uptime.config.ts` de uptimeflare.
4. **Webhooks:** las transiciones salen del mismo upsert con `RETURNING` (`created_at = ?17` → nuevo, `regressed_at = ?17` → regresión); dedupe en `last_notified`; tope de avisos de navegador por día; solo `environment = production`.
5. **Captura completa** (frames revalidados, capturador del navegador) en guía, snippets y turnos-medicos.
6. **Reemplazo de Sentry**, con OK.
