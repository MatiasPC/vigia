# Vigía Phase 1 (Ingest + Agent Integration) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A deployed Cloudflare Worker that ingests errors/logs with project/service/component context, lets agents manage projects and query events over REST and MCP, and serves an integration guide + zero-dependency reporter so a coding agent can wire any web project in one message. adp is connected and turnos-medicos is integrated as the trial.

**Architecture:** Hono app on Cloudflare Workers with D1 (SQLite). Thin route/MCP layers over a `services/` layer (one implementation, two faces). Aggregation in SQL (`event_counters` per fingerprint per hour) so error storms cost counters, not rows. Text assets (guide, llms.txt, reporter) are embedded at build time by a tiny script.

**Tech Stack:** TypeScript 6.0, Hono 4.13, zod 4.6, wrangler 4.151, D1, `@modelcontextprotocol/server` 2.3 (dual-era MCP: 2026-07-28 modern + stateless legacy), vitest 4.1 + `@cloudflare/vitest-plugin` 1.4 (the renamed `vitest-pool-workers`; do NOT install the deprecated package).

**Spec:** `docs/superpowers/specs/2026-10-20-vigia-design.md` (approved 2026-10-20). Executors read both.

## Global Constraints

- Repo: `~/Documents/solvi-projects/vigia`, branch `feat/phase-1`. Commits end with the attribution lines in effect for the session.
- License MIT. API, identifiers, code comments and the integration guide in English; README in English + Spanish.
- All API paths under `/api/v1`. Every error body: `{"error":{"code":"<snake_case>","message":"<actionable, with an example>","field"?:"…","hint"?:"…","issues"?:[{"field","message"}]}}`.
- Two token kinds: agent token (`AGENT_TOKEN` Worker secret, full access) and per-project ingest tokens (`vgi_` + 43 base64url chars, stored as SHA-256 hex, write-only for that project). Unauthenticated: `/`, `/health`, `/integrate.md`, `/llms.txt`, `/api/v1/openapi.json`, `/snippets/reporter.ts`.
- Limits (in `src/config.ts`, one constant each): batch ≤ 50 events; body ≤ 262144 bytes; message ≤ 1024 chars; stack ≤ 16384 chars; metadata ≤ 4096 bytes serialized, flat, string values ≤ 300 chars; full event rows stored ≤ 20 per fingerprint per hour (counters always increment); rate limit 300 events/minute/project; `occurred_at` more than 5 min in the future or 7 days in the past is replaced by `received_at`.
- Timestamps are ISO-8601 UTC strings with ms (`new Date().toISOString()`); hour buckets `YYYY-MM-DDTHH`, minute buckets `YYYY-MM-DDTHH:MM`.
- Severity ranks: info 1, warning 2, error 3, critical 4. Default severity: `error` for type `error`, `info` for type `log`. Types: `error` | `log` only.
- service/component: trimmed + lowercased, then must match `^[a-z0-9][a-z0-9._:/-]*$`, ≤ 80 chars (adp sends `client:/leads/:id`). Project slug: `^[a-z0-9][a-z0-9-]{1,39}$`.
- Privacy: no personal data leaves a client app; the hub re-applies the same redaction as a safety net. The reporter never throws and never blocks longer than its timeout (default 2000 ms).
- Free-tier budget: keep indexes to the ones listed in Task 1; no per-event writes beyond event row + counter upsert; token `last_used_at` written at most once per hour.
- Production actions (deploy aside, which the spec's acceptance (0) covers) are prepared, shown to Matías, and run only with his OK. Never touch `main` of adp or turnos-medicos.

## Review Focus

- **Error storm:** the same error 300+ times in a minute must yield HTTP 429 with `Retry-After` past the limit, ≤ 20 stored rows per fingerprint-hour, and exact counts in `event_counters`. → tests in Task 4.
- **Hub unreachable or hanging:** `reportError` returns its ref synchronously and `flushVigia()` settles within `timeoutMs` even if `fetch` never resolves; nothing throws. → test in Task 7.
- **Personal data in places the client forgot:** emails/phones inside `stack`, nested metadata objects and `wa_id`-style keys are redacted by the hub; stack paths like `node_modules/@supabase/x.js` are NOT mistaken for emails; ISO dates survive. → tests in Tasks 2 and 4.
- **Oversized / multibyte payloads:** a 5 KB emoji message is cut to 1024 chars without breaking JSON; a 100 KB stack to 16384; a 300 KB body gets 413. → tests in Task 4.
- **Bad clocks and bad input:** `occurred_at` in 2099 or 1999 is replaced by `received_at`; a non-ISO `occurred_at` or one bad event in a batch rejects the whole batch with 422 naming `[i].field`. → tests in Task 4.

---

### Task 1: Scaffold, schema and test harness

**Files:**
- Create: `package.json`, `wrangler.jsonc`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.dev.vars.example`, `LICENSE` (MIT, "Matías Peralta"), `migrations/0001_init.sql`, `scripts/embed.mjs`, `src/index.ts`, `src/env.ts`, `src/config.ts`, `src/version.ts`, `src/http/errors.ts`, `src/routes/public.ts`, `content/integrate.md` (placeholder `# Vigía integration guide\n\nHub: {{BASE_URL}}\n`), `content/llms.txt` (placeholder), `snippets/reporter.ts` (placeholder `export {};`), `test/apply-migrations.ts`, `test/helpers.ts`
- Test: `test/public.test.ts`

**Interfaces:**
- Produces:
  - `src/env.ts`: `interface Bindings { DB: D1Database; AGENT_TOKEN?: string; PUBLIC_URL?: string }`, `type AppEnv = { Bindings: Bindings; Variables: { project: ProjectRow; tokenId: string } }`, `interface ProjectRow { id: string; slug: string; name: string; description: string | null; url: string | null; repo_url: string | null; created_at: string; updated_at: string }`. (Name `Bindings`, not `Env`, to avoid clashing with `wrangler types` output.)
  - `src/http/errors.ts`: `class ApiError extends Error { status: number; code: string; extra?: { field?: string; hint?: string; issues?: { field: string; message: string }[]; [k: string]: unknown } }`, `fromZod(err: z.ZodError, prefix?: string): ApiError` (422 `invalid_field`, `field` = first issue path joined with `.` and array indexes as `[i]`, `issues` = all), `handleError(err, c): Response` (ApiError → its status/body; anything else → 500 `internal_error` + `console.error`), `handleNotFound(c): Response` (404 `not_found`, hint `"See /llms.txt for the API map"`).
  - `src/routes/public.ts`: Hono sub-app; `baseUrl(c): string` = `PUBLIC_URL` without trailing slash, else request origin.
  - `src/generated/content.ts` (generated, gitignored): `export const INTEGRATE_MD: string; export const LLMS_TXT: string; export const REPORTER_TS: string;`
  - `test/helpers.ts`: `AGENT_TOKEN = "test-agent-token-0123456789abcdef0123"`; `api(path: string, init?: { method?: string; body?: unknown; token?: string; headers?: Record<string,string>; rawBody?: string }): Promise<Response>` calling `exports.default.fetch` on `http://vigia.test` + path (JSON body serialized unless `rawBody`).

- [ ] **Step 1: Branch and install**

```bash
cd ~/Documents/solvi-projects/vigia && git checkout -b feat/phase-1
npm init -y
npm i hono@^4.13.13 zod@^4.6.7 @modelcontextprotocol/server@^2.3.1
npm i -D wrangler@^4.151.3 typescript@^6.0.3 vitest@~4.1.12 @cloudflare/vitest-plugin@^1.4.6 @modelcontextprotocol/client@^2.3.1
```
`package.json`: `"type": "module"`, `"private": true`, `"license": "MIT"`, scripts `embed` (`node scripts/embed.mjs`), `dev` (`wrangler dev`), `test` (`npm run embed && vitest run`), `typecheck` (`npm run embed && wrangler types && tsc --noEmit`), `deploy` (`npm run embed && wrangler deploy`), `db:migrate:local` (`wrangler d1 migrations apply vigia --local`), `gen-token` (`node -e "console.log('vga_'+require('crypto').randomBytes(32).toString('base64url'))"`).

- [ ] **Step 2: Config files**

`wrangler.jsonc`: name `vigia`, main `src/index.ts`, `compatibility_date` `2026-10-01`, `compatibility_flags: ["nodejs_compat"]`, `observability.enabled: true`, `d1_databases: [{ binding: "DB", database_name: "vigia", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: "migrations" }]` (placeholder id replaced at deploy, Task 10), `build: { command: "node scripts/embed.mjs", watch_dir: ["content", "snippets"] }`. `tsconfig.json`: strict, `target`/`module` ES2022, `moduleResolution: "bundler"`, `skipLibCheck: true`, `types: ["@cloudflare/vitest-plugin/types"]`, include `src`, `test`, `snippets`, `worker-configuration.d.ts`. `.gitignore`: `node_modules`, `.wrangler`, `.dev.vars`, `src/generated`. `.dev.vars.example`: `AGENT_TOKEN=vga_replace_me_with_npm_run_gen-token`.
`vitest.config.ts`: `defineConfig(async () => …)` using `cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings: { AGENT_TOKEN, TEST_MIGRATIONS: await readD1Migrations("./migrations") } } })` and `test.setupFiles: ["./test/apply-migrations.ts"]`, which calls `applyD1Migrations(env.DB, env.TEST_MIGRATIONS)`.

- [ ] **Step 3: Migration `migrations/0001_init.sql`**

Tables exactly (all `TEXT` timestamps; ids are prefixed strings from Task 2):
`projects(id PK, slug UNIQUE NOT NULL, name NOT NULL, description, url, repo_url, created_at NOT NULL, updated_at NOT NULL)`;
`ingest_tokens(id PK, project_id NOT NULL REFERENCES projects(id), token_hash UNIQUE NOT NULL, label NOT NULL, created_at NOT NULL, last_used_at, revoked_at)`;
`components(id PK, project_id NOT NULL REFERENCES projects(id), service NOT NULL, component NOT NULL, description, paths NOT NULL DEFAULT '[]', documented INTEGER NOT NULL DEFAULT 0, created_at NOT NULL, updated_at NOT NULL, UNIQUE(project_id, service, component))`;
`events(id PK, project_id NOT NULL, service NOT NULL, component NOT NULL, type NOT NULL, severity NOT NULL, message NOT NULL, stack, ref NOT NULL, fingerprint NOT NULL, environment, release, metadata NOT NULL DEFAULT '{}', occurred_at NOT NULL, received_at NOT NULL)` with indexes `events_project_time(project_id, occurred_at)` and `events_fingerprint_time(fingerprint, occurred_at)`;
`event_counters(fingerprint NOT NULL, hour NOT NULL, project_id NOT NULL, environment, service NOT NULL, component NOT NULL, type NOT NULL, message NOT NULL, severity_rank INTEGER NOT NULL, count INTEGER NOT NULL, first_at NOT NULL, last_at NOT NULL, PRIMARY KEY(fingerprint, hour))` with index `event_counters_project_hour(project_id, hour)`;
`rate_limits(project_id NOT NULL, minute NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(project_id, minute))`.
No other indexes (each one costs a written row per insert on D1).

- [ ] **Step 4: Write the failing tests in `test/public.test.ts`**

```ts
it("GET /health is public and reports ok", async () => {
  const r = await api("/health");
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ status: "ok", service: "vigia", version: VERSION });
});
it("unknown routes return the agent error shape", async () => {
  const r = await api("/nope");
  expect(r.status).toBe(404);
  expect(await r.json()).toEqual({ error: { code: "not_found", message: expect.any(String), hint: "See /llms.txt for the API map" } });
});
it("GET /integrate.md interpolates the hub URL", async () => {
  const r = await api("/integrate.md");
  expect(r.headers.get("content-type")).toContain("text/markdown");
  expect(await r.text()).toContain("http://vigia.test");
});
it("migrations created every table", async () => {
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>();
  expect(results.map((t) => t.name)).toEqual(expect.arrayContaining(["projects", "ingest_tokens", "components", "events", "event_counters", "rate_limits"]));
});
```

- [ ] **Step 5: Run to see them fail** — `npm test` → FAIL (no app yet).

- [ ] **Step 6: Implement** `scripts/embed.mjs` (reads the three source files, writes `src/generated/content.ts` with `JSON.stringify`ed strings), `src/version.ts` (`export const VERSION = "0.1.0"`), `src/index.ts` (`new Hono<AppEnv>()`, mounts `public` routes, `onError(handleError)`, `notFound(handleNotFound)`, `export default app`), `public.ts` routes `GET /` (text/plain: one line naming `/llms.txt`, `/integrate.md`, `/api/v1/openapi.json`), `GET /health`, `GET /integrate.md` (`text/markdown; charset=utf-8`, `{{BASE_URL}}` replaced everywhere), `GET /llms.txt` (`text/plain; charset=utf-8`, same interpolation), `GET /snippets/reporter.ts` (`text/plain; charset=utf-8`, `REPORTER_TS` verbatim).

- [ ] **Step 7: Run** `npm test` → 4 PASS; `npm run typecheck` → exit 0.

- [ ] **Step 8: Commit** `feat: scaffold Worker, D1 schema and test harness`.

---

### Task 2: Identity and privacy primitives

**Files:**
- Modify: `snippets/reporter.ts` (privacy section only)
- Create: `src/lib/time.ts`, `src/lib/fingerprint.ts`, `src/lib/tokens.ts`, `src/lib/redact.ts` (re-exports `redactText`, `cleanMetadata` from `../../snippets/reporter` — one implementation shared by hub and clients)
- Test: `test/lib.test.ts`

**Interfaces:**
- Produces:
  - `snippets/reporter.ts`: `export function redactText(text: string): string`; `export function cleanMetadata(meta: unknown): Record<string, string | number | boolean | null>`.
  - `src/lib/time.ts`: `parseWindow(since?: string, until?: string, now?: Date): { since: string; until: string; hours: number }` (accepts `30m`/`24h`/`7d` or ISO; default `24h`; max `90d`; invalid → `ApiError` 422 `invalid_field` field `since`/`until`, message with examples `"24h", "7d", "2026-10-20T00:00:00Z"`); `hourBucket(iso: string): string`; `minuteBucket(iso: string): string`.
  - `src/lib/fingerprint.ts`: `normalizeMessage(message: string): string`; `fingerprint(p: { projectId: string; environment: string | null; service: string; component: string; type: string; message: string }): Promise<string>` = first 16 hex of SHA-256 of the six fields joined by `\n` with the message normalized and `environment ?? ""`.
  - `src/lib/tokens.ts`: `newId(prefix: "prj" | "tok" | "cmp" | "evt"): string` (`<prefix>_` + 32 hex), `generateIngestToken(): string`, `sha256Hex(s: string): Promise<string>`, `safeEqual(a: string, b: string): Promise<boolean>` (compares SHA-256 digests with `crypto.subtle.timingSafeEqual`), `shortRef(): string` (8 hex).

Redaction rules (exact):
- Emails: `/[^\s@/\\<>()"',;:]+@[^\s@/\\<>()"',;:]+\.[a-z]{2,}/gi` → `[email]` (excluding `/` keeps `node_modules/@scope/x.js` intact).
- Digit runs: `/\+?\d(?:[\s().-]?\d){6,}/g` → `[num]`, except matches starting with `YYYY-MM-DD`, which are kept.
- `cleanMetadata`: non-object input → `{}`. Keys matching `/(passw|secret|token|api[-_]?key|authorization|cookie|e-?mail|phone|celular|tel[eé]fono|dni|cuit|cuil|wa_?id|^to$|^from$|^body$|^text$|^content$|^caption$|^message_?(text|body)$)/i` → `"[redacted]"`. `undefined` values dropped; numbers/booleans/null kept; nested objects/arrays → `JSON.stringify` then treated as strings. Strings: `redactText` (keys matching `/(id|ref|sha|digest|release|version|fingerprint)$/i` skip only the digit rule), then cut to 300 chars. If the serialized result exceeds 4096 bytes, drop keys from the end until it fits and set `_truncated: true`.

normalizeMessage rules: UUIDs → `<uuid>`; hex tokens ≥ 8 chars containing a digit → `<hex>`; remaining numbers (`\d+(\.\d+)?`) → `<n>`; whitespace collapsed; trimmed.

- [ ] **Step 1: Write the failing tests in `test/lib.test.ts`**

```ts
expect(redactText("mail juan.perez@gmail.com tel +54 9 221 555-1234 dni 30.123.456"))
  .toBe("mail [email] tel [num] dni [num]");
expect(redactText("at f (/app/node_modules/@supabase/auth-js/dist/main.js:12:7)")).toContain("@supabase/auth-js");
expect(redactText("failed at 2026-10-20T16:09:42Z")).toBe("failed at 2026-10-20T16:09:42Z");
expect(cleanMetadata({ phone: "1", wa_id: "5492215551234", waMessageId: "wamid.HBgN5492215551234", path: "/x", n: 3, nested: { email: "a@b.co" } }))
  .toEqual({ phone: "[redacted]", wa_id: "[redacted]", waMessageId: "wamid.HBgN5492215551234", path: "/x", n: 3, nested: '{"email":"[email]"}' });
expect(JSON.stringify(cleanMetadata(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "x".repeat(300)]))) ).length).toBeLessThanOrEqual(4096);
expect(normalizeMessage("Lead 3f2a9c1e-1111-2222-3333-444455556666 failed after 1200 ms (a1b2c3d4e5)"))
  .toBe("Lead <uuid> failed after <n> ms (<hex>)");
const base = { projectId: "prj_1", environment: "production", service: "bot", component: "send", type: "error" };
expect(await fingerprint({ ...base, message: "timeout after 1200 ms" })).toBe(await fingerprint({ ...base, message: "timeout after 900 ms" }));
expect(await fingerprint({ ...base, message: "x" })).not.toBe(await fingerprint({ ...base, environment: "development", message: "x" }));
expect(await fingerprint({ ...base, message: "x" })).toMatch(/^[0-9a-f]{16}$/);
expect(parseWindow("24h", undefined, new Date("2026-10-20T12:00:00Z"))).toEqual({ since: "2026-10-19T12:00:00.000Z", until: "2026-10-20T12:00:00.000Z", hours: 24 });
expect(() => parseWindow("yesterday")).toThrow(ApiError);
expect(hourBucket("2026-10-20T16:09:42.000Z")).toBe("2026-10-20T16");
expect(generateIngestToken()).toMatch(/^vgi_[A-Za-z0-9_-]{43}$/);
expect(await safeEqual("abc", "abc")).toBe(true); expect(await safeEqual("abc", "abd")).toBe(false);
```

- [ ] **Step 2: Run** `npm test -- test/lib.test.ts` → FAIL.
- [ ] **Step 3: Implement** the four modules and the privacy section of the reporter.
- [ ] **Step 4: Run** → PASS; typecheck → 0.
- [ ] **Step 5: Commit** `feat: redaction, fingerprints, tokens and time windows`.

---

### Task 3: Auth, projects, ingest tokens and the component catalog

**Files:**
- Create: `src/http/auth.ts`, `src/schemas.ts` (project/token/component schemas; Tasks 4–5 add the rest), `src/services/projects.ts`, `src/services/components.ts`, `src/routes/projects.ts`
- Modify: `src/index.ts` (mount `/api/v1/projects`)
- Test: `test/projects.test.ts`, `test/auth.test.ts`

**Interfaces:**
- Consumes: `ApiError`, `newId`, `generateIngestToken`, `sha256Hex`, `safeEqual`, `ProjectRow`, `AppEnv`.
- Produces:
  - `src/http/auth.ts`: `requireAgent: MiddlewareHandler<AppEnv>`; `requireIngest: MiddlewareHandler<AppEnv>` (sets `project`, `tokenId`).
    - Missing/blank bearer → 401 `missing_token`; `AGENT_TOKEN` unset or < 24 chars → 503 `agent_token_not_configured`; on agent routes a `vgi_` token → 403 `wrong_token_type` (hint: agent token required); on ingest routes a non-`vgi_` token → 403 `wrong_token_type` (hint: `POST /api/v1/projects/:slug/test-event` for agents); unknown or revoked → 401 `invalid_token`.
  - `src/schemas.ts`: `ProjectCreate` ({slug, name, description?, url?, repo_url?}; slug regex message: `"slug must be lowercase letters, digits and dashes, e.g. 'adp' or 'turnos-medicos'"`), `ProjectPatch` (all optional except slug absent), `TokenCreate` ({label?: ≤ 40, default "default"}), `ComponentInput` ({service, component, description: 1–300 chars, paths?: string[] ≤ 20}), `ComponentsUpsert` ({components: ComponentInput[] 1–100}), `serviceName`/`componentName` (shared zod pieces implementing the Global Constraints rule; message example `"e.g. 'web', 'api', 'bot', 'edge', 'cron'"`).
  - `src/services/projects.ts`: `ProjectView` (ProjectRow minus id), `TokenView { id; label; created_at; last_used_at; revoked_at }`, `createProject(db, input): Promise<{ project: ProjectView; ingest_token: { id: string; label: string; token: string }; hint: string }>` (first token label `"local"`; `hint` tells the agent to store it as `VIGIA_INGEST_TOKEN`, server-only), `listProjects(db): Promise<(ProjectView & { components_count: number; last_event_at: string | null })[]>`, `getProject(db, slug): Promise<{ project: ProjectView; components: ComponentView[]; tokens: TokenView[] }>`, `updateProject(db, slug, patch): Promise<ProjectView>`, `requireProjectRow(db, slug): Promise<ProjectRow>` (404 `project_not_found`, hint `"GET /api/v1/projects lists existing slugs"`), `createToken(db, slug, label): Promise<{ id: string; label: string; token: string }>`, `revokeToken(db, slug, tokenId): Promise<void>` (404 `token_not_found`), `findProjectByIngestToken(db, token): Promise<{ project: ProjectRow; tokenId: string } | null>`.
  - `src/services/components.ts`: `ComponentView { service; component; description: string | null; paths: string[]; documented: boolean; created_at; updated_at }`, `upsertComponents(db, slug, items): Promise<ComponentView[]>` (sets `documented = 1`, overwrites description/paths), `listComponents(db, projectId): Promise<ComponentView[]>` (ordered by service, component), `deleteComponent(db, slug, service, component): Promise<void>` (404 `component_not_found`), `ensureComponentStmts(db, projectId, pairs: { service: string; component: string }[], now: string): D1PreparedStatement[]` (`INSERT … ON CONFLICT DO NOTHING`, `documented = 0`).
  - Routes (all `requireAgent`): `POST /api/v1/projects` → 201 (409 `project_exists`, hint `"POST /api/v1/projects/<slug>/tokens issues a new ingest token"`); `GET /api/v1/projects`; `GET|PATCH /api/v1/projects/:slug`; `POST /api/v1/projects/:slug/tokens` → 201; `DELETE /api/v1/projects/:slug/tokens/:id`; `GET|PUT /api/v1/projects/:slug/components`; `DELETE /api/v1/projects/:slug/components?service=&component=`.

- [ ] **Step 1: Write the failing tests**

`test/auth.test.ts`: no header → 401 `missing_token`; wrong agent token → 401 `invalid_token`; ingest token on `GET /api/v1/projects` → 403 `wrong_token_type`; `AGENT_TOKEN` too short → 503 (call the middleware through `app.fetch` with a hand-built bindings object). The ingest-route assertions live in Task 4.
`test/projects.test.ts`:
```ts
it("creates a project and returns the local token once", async () => {
  const r = await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug: "adp", name: "ADP CRM", url: "https://adp-crm.vercel.app" } });
  expect(r.status).toBe(201);
  const b = await r.json();
  expect(b.ingest_token).toMatchObject({ label: "local", token: expect.stringMatching(/^vgi_/) });
  expect(b.project).not.toHaveProperty("id");
  const stored = await env.DB.prepare("SELECT token_hash FROM ingest_tokens").first<{ token_hash: string }>();
  expect(stored!.token_hash).toBe(await sha256Hex(b.ingest_token.token));
  const again = await (await api("/api/v1/projects/adp", { token: AGENT_TOKEN })).json();
  expect(JSON.stringify(again)).not.toContain(b.ingest_token.token);
});
it("rejects bad slugs with an example", …) // "ADP CRM" → 422 invalid_field, field "slug", message contains "turnos-medicos"
it("duplicate slug → 409 project_exists with a token hint", …)
it("upserts the catalog and marks it documented", …) // PUT two components, GET returns both with documented: true and paths
it("lowercases service/component and rejects invalid ones", …) // "Bot" stored as "bot"; "bad name!" → 422 field "components[0].component"
it("issues and revokes extra tokens", …) // POST tokens {label:"production"} → 201; DELETE → 200; GET project shows revoked_at set
it("lists projects with component counts", …)
```

- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** schemas, services, auth, routes. Routes validate with `schema.safeParse` and throw `fromZod`.
- [ ] **Step 4: Run** → PASS; typecheck → 0.
- [ ] **Step 5: Commit** `feat: agent and ingest auth, projects, tokens and component catalog`.

---

### Task 4: Event ingestion

**Files:**
- Create: `src/services/ingest.ts`, `src/services/ratelimit.ts`, `src/routes/events.ts` (ingest route here; Task 5 adds queries)
- Modify: `src/schemas.ts` (add `EventIn`), `src/index.ts` (mount `/api/v1/events`)
- Test: `test/ingest.test.ts`

**Interfaces:**
- Consumes: `requireIngest`, `redactText`, `cleanMetadata`, `fingerprint`, `hourBucket`, `minuteBucket`, `newId`, `shortRef`, `ensureComponentStmts`.
- Produces:
  - `EventIn` zod: `{ project?: string; service; component; type: "error" | "log"; severity?: "info"|"warning"|"error"|"critical"; message: string (≥ 1 char, longer is truncated, not rejected); stack?: string; ref?: string ≤ 64; environment?: string ≤ 32; release?: string ≤ 64; occurred_at?: ISO datetime string; metadata?: object }`. `type: "heartbeat"` → 422 `invalid_field` with message `"heartbeats are not events; see /integrate.md"`.
  - `consumeRateLimit(db, projectId: string, n: number, now: Date): Promise<{ ok: boolean; retryAfterSeconds: number }>` — upsert `rate_limits` adding `n` with `RETURNING count`; `ok = count <= 300`; when the upsert created the row (count === n) also delete that project's rows older than 10 minutes.
  - `ingestEvents(db, project: ProjectRow, tokenId: string, body: unknown, now?: Date): Promise<{ accepted: number; stored: number; ids: (string | null)[]; refs: string[] }>`.
  - `POST /api/v1/events` (`requireIngest`): accepts one object or an array; responds 202 with the result. Body read as text first: > 262144 bytes → 413 `payload_too_large`; bad JSON → 400 `invalid_json`; `[]` → 422 `empty_batch`; > 50 → 422 `batch_too_large`; `project` present and ≠ token's slug → 403 `project_mismatch`; rate limit → 429 `rate_limited` + `Retry-After` header and `retry_after_seconds` in the body.

Ingest algorithm (the part the signature does not determine):
1. Validate every event first (one invalid event rejects the batch; `field` prefixed `[i].` only when the body was an array).
2. Rate-limit with the batch size.
3. Per event: id `newId("evt")`, `ref ?? shortRef()`, severity default by type, `message = redactText(message).slice(0, 1024)`, `stack = redactText(stack).slice(0, 16384)`, `metadata = cleanMetadata(metadata)`, `occurred_at` clamped per Global Constraints, `received_at = now`, fingerprint over the redacted message.
4. Group by `(fingerprint, hourBucket(occurred_at))`; one upsert per group adding the group size, `severity_rank = MAX(...)`, `message = excluded.message`, `first_at = MIN`, `last_at = MAX`, `RETURNING count`. Store the first `max(0, 20 - (count - groupSize))` events of the group.
5. One `db.batch`: event inserts for stored events + `ensureComponentStmts` for distinct pairs + `UPDATE ingest_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)` (now − 1 h).
6. `ids[i]` is the stored id or `null` when only counted; `refs[i]` always present.

- [ ] **Step 1: Write the failing tests in `test/ingest.test.ts`** (helper `ingest(token, body)`; each test creates its own project via the API)

```ts
it("stores an adp-shaped event with context and returns ids", …) // payload copied from spec §8.1; 202 {accepted:1, stored:1, ids:[/^evt_/], refs:["a1b2c3d4"]}; row has service "bot", component "whatsapp-send", severity "critical", fingerprint /^[0-9a-f]{16}$/
it("accepts a minimal event and fills defaults", …) // {service, component, type:"error", message} → severity "error", ref 8 hex, occurred_at == received_at
it("auto-registers unknown components as undocumented without clobbering documented ones", …)
it("agent token → 403 wrong_token_type; revoked ingest token → 401 invalid_token", …)
it("project mismatch → 403 project_mismatch", …)
it("one bad event rejects the whole batch naming the index", async () => {
  const r = await ingest(tok, [ok, { ...ok, occurred_at: "yesterday" }]);
  expect(r.status).toBe(422);
  expect((await r.json()).error.field).toBe("[1].occurred_at");
  expect(await count("events")).toBe(0);
});
it("51 events → 422 batch_too_large; [] → 422 empty_batch; 300 KB → 413; not JSON → 400", …)
it("truncates oversize fields instead of rejecting", async () => {
  const r = await ingest(tok, { ...ok, message: "😀".repeat(5000), stack: "x".repeat(100_000) });
  expect(r.status).toBe(202);
  const row = await lastEvent();
  expect([...row.message].length).toBeLessThanOrEqual(1024); expect(row.stack.length).toBe(16384);
});
it("redacts PII the client missed (stack, nested metadata, wa_id)", …) // email in stack → "[email]"; metadata {wa_id:"549…", ctx:{phone:"…"}} → wa_id "[redacted]", ctx string without digits run
it("replaces skewed occurred_at with received_at", …) // "2099-01-01T00:00:00Z" and "1999-01-01T00:00:00Z"
it("groups storms: counts everything, stores at most 20 per fingerprint-hour", async () => {
  for (let i = 0; i < 3; i++) await ingest(tok, Array.from({ length: 50 }, (_, j) => ({ ...ok, message: `timeout after ${i * 50 + j} ms` })));
  expect(await count("events")).toBe(20);
  const c = await env.DB.prepare("SELECT SUM(count) n FROM event_counters").first<{ n: number }>();
  expect(c!.n).toBe(150);
});
it("rate limits past 300 events per minute with Retry-After", async () => {
  for (let i = 0; i < 6; i++) expect((await ingest(tok, batchOf50)).status).toBe(202);
  const r = await ingest(tok, ok);
  expect(r.status).toBe(429); expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
});
it("separates environments into different fingerprints", …)
```

- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; typecheck → 0.
- [ ] **Step 5: Commit** `feat: event ingestion with redaction, fingerprints, sampling and rate limit`.

---

### Task 5: Event queries and the connection test

**Files:**
- Create: `src/services/events.ts`
- Modify: `src/schemas.ts` (add `EventsQuery`, `GroupsQuery`), `src/routes/events.ts`, `src/routes/projects.ts` (test-event route)
- Test: `test/queries.test.ts`

**Interfaces:**
- Consumes: `parseWindow`, `hourBucket`, `requireProjectRow`, `ingestEvents` (test event goes through the real pipeline), `listComponents`.
- Produces:
  - `EventsQuery`: `{ project?, service?, component?, severity?, type?, environment?, fingerprint?, ref?, since?, until?, limit? (1–200, default 50), cursor? }`. `GroupsQuery`: `{ project?, service?, component?, environment?, since?, until?, limit? (1–100, default 20) }`.
  - `EventSummary { id; project: string /* slug */; service; component; type; severity; message; ref; fingerprint; environment; release; metadata: object; occurred_at; received_at; stack_head: string | null /* first 10 lines */ }`; `EventFull = EventSummary & { stack: string | null }`.
  - `listEvents(db, q): Promise<{ events: EventSummary[]; next_cursor: string | null }>` — newest first by `(occurred_at, id)`; cursor = base64url of `occurred_at|id`; unknown `project` → 404 `project_not_found`.
  - `getEvent(db, id): Promise<EventFull>` — 404 `event_not_found`.
  - `listGroups(db, q): Promise<{ window: { since; until; hours; granularity: "hour" }; total_in_window: number; truncated: boolean; groups: Group[] }>` with `Group { fingerprint; project; service; component; component_description: string | null; component_paths: string[]; documented: boolean; type; environment; severity_max: "info"|"warning"|"error"|"critical"; message; count_in_window; count_prev_window; first_seen; last_seen; is_new; sample_event_id: string | null }`. Window counts sum counter rows with `hour` in `[hourBucket(since), hourBucket(until)]`; previous window is the same length immediately before `since`; `first_seen` = MIN(`first_at`) across all rows of the fingerprint; `is_new` = `first_seen >= since`; `sample_event_id` = newest stored event of the fingerprint; ordered by severity rank desc, count desc; `truncated` when more groups exist than `limit`. Done in SQL (CTE + correlated subqueries), not in JS.
  - `sendTestEvent(db, slug): Promise<{ event_id: string; ref: string; fingerprint: string }>` — ingests `{service: "vigia", component: "connection-test", type: "log", severity: "info", message: "Vigía connection test", environment: "test"}` for the project.
  - Routes (`requireAgent`): `GET /api/v1/events`, `GET /api/v1/events/groups` (registered before `/:id`), `GET /api/v1/events/:id`, `POST /api/v1/projects/:slug/test-event` → 201.

- [ ] **Step 1: Write the failing tests in `test/queries.test.ts`** — seed through the real ingest route with explicit `occurred_at`s, then:

```ts
it("filters events by service/component/severity/ref and paginates", …) // 3 events, limit 2 → 2 + next_cursor; second page 1 event; ?ref=a1b2c3d4 → exactly that one
it("lists summaries with stack_head and returns the full stack by id", …) // 30-line stack → stack_head has 10 lines; GET /:id has all 30
it("groups by fingerprint with trend, novelty and catalog context", async () => {
  // catalog: bot/whatsapp-send documented with paths ["lib/bot/whatsapp.ts"]
  // 2 events 30h ago + 5 events 2h ago with same fingerprint; 1 critical new fingerprint 1h ago
  const g = await (await api("/api/v1/events/groups?project=adp&since=24h", { token: AGENT_TOKEN })).json();
  expect(g.groups[0]).toMatchObject({ severity_max: "critical", is_new: true, count_in_window: 1 });
  expect(g.groups[1]).toMatchObject({ component_paths: ["lib/bot/whatsapp.ts"], count_in_window: 5, count_prev_window: 2, is_new: false });
  expect(g.total_in_window).toBe(6);
});
it("marks truncated when more groups than limit", …)
it("test-event goes through ingest and is queryable", …)
it("unknown project or event → 404 with hint", …)
```

- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; typecheck → 0.
- [ ] **Step 5: Commit** `feat: event queries, fingerprint groups and connection test`.

---

### Task 6: MCP server

**Files:**
- Create: `src/mcp/server.ts`, `src/mcp/tools.ts`
- Modify: `src/index.ts` (mount `ALL /mcp` behind `requireAgent`)
- Test: `test/mcp.test.ts`

**Interfaces:**
- Consumes: every service from Tasks 3–5, the zod schemas, `INTEGRATE_MD` + `baseUrl`.
- Produces: `buildMcpServer(env: Bindings, baseUrl: string): McpServer` and the `/mcp` route = `createMcpHandler(() => buildMcpServer(c.env, baseUrl(c)), { responseMode: "json" }).fetch(c.req.raw)` (default `legacy: "stateless"` keeps 2025-era clients working). Server name `vigia`, version `VERSION`, `instructions`: one paragraph saying what Vigía is and to call `get_integration_guide` first when integrating a project.

Tools (name → service; input schema = the matching zod schema). Each description says what it does, when to use it and an example value:
`get_integration_guide` {} → interpolated `INTEGRATE_MD`; `list_projects`; `get_project` {slug}; `create_project` (ProjectCreate); `create_ingest_token` {slug, label?}; `upsert_components` {slug, components}; `list_events` (EventsQuery); `get_event` {id}; `list_event_groups` (GroupsQuery); `send_test_event` {slug}.
Results: `content: [{ type: "text", text: JSON.stringify(result, null, 2) }]`; an `ApiError` becomes `isError: true` with the same JSON error body as REST.

- [ ] **Step 1: Write the failing tests in `test/mcp.test.ts`**

```ts
it("a modern client lists all tools", async () => {
  const client = await connect(); // @modelcontextprotocol/client over Streamable HTTP, fetch → exports.default.fetch, Authorization header
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(["create_ingest_token","create_project","get_event","get_integration_guide","get_project","list_event_groups","list_events","list_projects","send_test_event","upsert_components"]);
});
it("create_project → send_test_event → list_events round-trips", …)
it("tool errors come back as isError with the REST error body", …) // get_project {slug:"nope"} → isError, text contains "project_not_found"
it("a legacy initialize POST still works (2025-era clients)", async () => {
  const r = await api("/mcp", { method: "POST", token: AGENT_TOKEN, headers: { accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } } });
  expect(r.status).toBe(200);
  expect((await r.json()).result.serverInfo.name).toBe("vigia");
});
it("/mcp requires the agent token", …) // no header → 401 missing_token
```

- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** If the SDK needs a JSON-schema validator in workerd, pass its `cfworker` provider (no `ajv`/`eval` in Workers).
- [ ] **Step 4: Run** → PASS; typecheck → 0.
- [ ] **Step 5: Commit** `feat: MCP server (dual-era, stateless) mirroring the agent API`.

---

### Task 7: The reporter snippet

**Files:**
- Modify: `snippets/reporter.ts` (delivery section; keep Task 2's privacy section and its exports)
- Test: `test/reporter.test.ts`

**Interfaces:**
- Produces (the file is copied verbatim into client projects; zero imports; header comment states version `1`, the source URL `{{BASE_URL}}/snippets/reporter.ts` is NOT interpolated here — keep it a plain comment `Source: <hub>/snippets/reporter.ts`):
  - `type Severity = "info" | "warning" | "error" | "critical"`
  - `interface VigiaContext { service: string; component: string; severity?: Severity; metadata?: Record<string, unknown> }`
  - `interface VigiaConfig { url?: string; token?: string; environment?: string; release?: string; waitUntil?: (p: Promise<unknown>) => void; timeoutMs?: number; log?: boolean }`
  - `configureVigia(config: VigiaConfig): void` (merges)
  - `reportError(error: unknown, ctx: VigiaContext): string` — returns ref; same error object reported twice returns the first ref without sending again (WeakMap); message from `mensajeReporte` string property if present, else `Error.message`, else the string, else `"Non-Error thrown: <typeof>"`.
  - `reportEvent(ev: { service: string; component: string; message: string; type?: "error" | "log"; severity?: Severity; metadata?: Record<string, unknown> }): string`
  - `flushVigia(): Promise<void>` — resolves when every in-flight send has settled.
- Resolution order: config value, then env `VIGIA_URL`, `VIGIA_INGEST_TOKEN`, `VIGIA_ENVIRONMENT` (then `VERCEL_ENV`, then `NODE_ENV`, else `"unknown"`), `VIGIA_RELEASE` (then `VERCEL_GIT_COMMIT_SHA`). Env read through `globalThis.process?.env` or `globalThis.Deno?.env.get`, each in try/catch.
- Behavior: always `console.error("[vigia] " + JSON.stringify({ ref, service, component, severity, message }))` unless `log: false`; without url or token, no network. Send = `POST {url}/api/v1/events`, Bearer token, `AbortSignal.timeout(timeoutMs ?? 2000)`; non-2xx → `console.error("[vigia] hub responded <status>")`; any throw → `console.error("[vigia] send failed: <name>")`. The promise is tracked for `flushVigia` and handed to `waitUntil` inside try/catch (falls back silently). Payload applies `redactText`/`cleanMetadata` and the hub's length limits before sending.

- [ ] **Step 1: Write the failing tests in `test/reporter.test.ts`** (stub `globalThis.fetch` with `vi.fn`; reset config between tests with `configureVigia({ url: undefined, token: undefined, waitUntil: undefined })`)

```ts
it("returns a ref and logs even without a hub configured, with no network", …)
it("posts a redacted event to {url}/api/v1/events with the bearer token", …) // body.message has [email]; header Authorization "Bearer vgi_x"
it("reports the same error object once", …)
it("prefers mensajeReporte over message", …)
it("hands the send to waitUntil and falls back when waitUntil throws", …)
it("never throws or hangs when the hub hangs", async () => {
  globalThis.fetch = vi.fn((_u, init) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new DOMException("t", "TimeoutError"))))) as never;
  configureVigia({ url: "https://hub.test", token: "vgi_x", timeoutMs: 50 });
  const t0 = Date.now();
  expect(() => reportError(new Error("boom"), { service: "web", component: "x" })).not.toThrow();
  await flushVigia();
  expect(Date.now() - t0).toBeLessThan(1000);
});
it("the served snippet is the tested file", async () => { expect(await (await api("/snippets/reporter.ts")).text()).toBe(REPORTER_TS); expect(REPORTER_TS).toContain("export function reportError"); });
```

- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; typecheck → 0.
- [ ] **Step 5: Commit** `feat: zero-dependency reporter snippet`.

---

### Task 8: Agent-facing docs: integration guide, llms.txt, OpenAPI, skill, README

**Files:**
- Modify: `content/integrate.md`, `content/llms.txt`, `src/routes/public.ts` (openapi route)
- Create: `src/openapi.ts`, `skills/vigia/SKILL.md`, `README.md`
- Test: `test/docs.test.ts`

**Interfaces:**
- Produces: `buildOpenApi(baseUrl: string): object` (OpenAPI 3.1; request schemas from `z.toJSONSchema` of the zod schemas; every route of Tasks 3–5 plus the public ones; `bearerAuth` scheme; servers `[{ url: baseUrl }]`), served at `GET /api/v1/openapi.json`.

`content/integrate.md` is written for a coding agent and is the product's most important copy. Use `{{BASE_URL}}` for the hub. Required sections, in order, implementing spec §9.2 steps 1–10 (follow the spec's wording for each step's decisions):
1. **Goal and done-definition** (step 10's checklist up front).
2. **What you need**: hub URL, agent token via the `vigia` MCP server or `VIGIA_AGENT_TOKEN`; if missing, ask the human for exactly that and nothing else.
3. **Map the project**: service = layer (`web`, `api`, `bot`, `email`, `cron`, `edge`…), component = concrete part with one-line description and paths; `create_project` / `POST /api/v1/projects`, then `upsert_components`. Re-integration: `get_project` + `create_ingest_token`.
4. **Tokens and env**: `VIGIA_URL` and `VIGIA_INGEST_TOKEN`, server-only, never `NEXT_PUBLIC_`; the `local` token goes in `.env.local` (or `supabase/functions/.env`); issue a `production` token with `create_ingest_token` and **prepare but do not run** `vercel env add VIGIA_URL production`, `vercel env add VIGIA_INGEST_TOKEN production`, `supabase secrets set VIGIA_URL=… VIGIA_INGEST_TOKEN=… VIGIA_ENVIRONMENT=production`, `supabase functions deploy <fn>`; show them to the human and run only on an explicit OK.
5. **Copy the reporter** from `{{BASE_URL}}/snippets/reporter.ts` byte-for-byte (`curl -fsSL`), and add a project wrapper.
6. **Hook it in** — recipes with code: Next.js 15+ App Router (`lib/vigia/index.ts` with `import "server-only"`, `configureVigia({ url: process.env.VIGIA_URL, token: process.env.VIGIA_INGEST_TOKEN, environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV, release: process.env.VERCEL_GIT_COMMIT_SHA, waitUntil: after })`; `instrumentation.ts` `onRequestError` → `reportError` + `await flushVigia()`; `error.tsx`/`global-error.tsx` → `POST /api/client-error` route (same-origin check, ≤ 4 KB, 20/min, returns `{ ref }`, no stack); server actions and route handlers; silent `catch {}`), Next.js 14 (no `after`: use `waitUntil` from `@vercel/functions` if installed, else `await flushVigia()` in catch blocks), Supabase Edge Functions (`supabase/functions/_shared/vigia.ts`, `Deno.env.get`, `waitUntil: (p) => EdgeRuntime.waitUntil(p)` guarded by `typeof EdgeRuntime !== "undefined"`, wrap `Deno.serve` handler), generic Node (`uncaughtException`/`unhandledRejection` → report + flush). The expected-vs-unexpected rule (validation, permission and business-rule errors are not reported; natives, network, timeouts, integrations and infra DB errors are), citing adp's `lib/observability/errores.ts` as the reference pattern. Severity guidance: `critical` = the product is down for users or an integration credential is dead.
7. **Health endpoint**: if the app has none, add `GET /api/health` returning `{status: "ok"|"degraded"|"down", checked_at, version, checks: {…}}` (200 for ok/degraded, 503 for down); for `pg_cron`, expose job status there instead of `pg_net` pings. Note that monitor registration arrives in a later hub version (check `/llms.txt`).
8. **Privacy**: no personal data or message contents in events; what the reporter and hub redact.
9. **Leave a `## Vigía` block** in `CLAUDE.md`/`AGENTS.md` — give the exact template: slug, hub URL, env names, the service/component catalog table, how to report from new code, the expected-vs-unexpected rule in one line, and that the catalog names are the shared convention with the feedback tool.
10. **Verify through the app's own reporter**: start the app in dev, trigger a real error through app code (e.g. `curl -X POST localhost:3000/api/client-error -H 'content-type: application/json' -d '{"message":"vigia smoke test","path":"/"}'`, or a dev-only path that calls `reportError`), then `list_events {project, since: "10m"}` and confirm service/component; `send_test_event` only proves connectivity. Final report to the human: what was instrumented, the catalog, and the pending production commands.

`content/llms.txt`: title, one-paragraph summary, links (`{{BASE_URL}}/integrate.md`, `{{BASE_URL}}/api/v1/openapi.json`, `{{BASE_URL}}/snippets/reporter.ts`, `{{BASE_URL}}/mcp`), auth rules, and one line per REST endpoint.
`skills/vigia/SKILL.md`: frontmatter `name: vigia`, description triggering on "integrate Vigía", "report errors to Vigía", "query Vigía events"; body ≤ 25 lines: fetch `<hub>/integrate.md` (hub URL from the `vigia` MCP server or `VIGIA_URL`) and follow it; do not duplicate the guide.
`README.md`: English then Spanish (`## Español`): what it is, 5-minute local quickstart (`npm i`, `cp .dev.vars.example .dev.vars` + `npm run gen-token`, `npm run db:migrate:local`, `npm run dev`), curl examples (create project, send event, list groups), deploy steps (`wrangler login`, `wrangler d1 create vigia`, paste id, `wrangler d1 migrations apply vigia --remote`, `wrangler secret put AGENT_TOKEN`, `npm run deploy`), `claude mcp add --transport http vigia <hub>/mcp --header "Authorization: Bearer <AGENT_TOKEN>"`, roadmap (digest, monitors, Telegram), license.

- [ ] **Step 1: Write the failing tests in `test/docs.test.ts`**

```ts
it("integrate.md covers the ten steps and never leaks a placeholder", async () => {
  const md = await (await api("/integrate.md")).text();
  for (const s of ["VIGIA_URL", "VIGIA_INGEST_TOKEN", "NEXT_PUBLIC_", "onRequestError", "EdgeRuntime.waitUntil", "## Vigía", "send_test_event", "http://vigia.test/snippets/reporter.ts", "/api/health"]) expect(md).toContain(s);
  expect(md).not.toContain("{{");
});
it("openapi.json lists every route with bearer auth", async () => {
  const doc = await (await api("/api/v1/openapi.json")).json();
  expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/api/v1/projects", "/api/v1/projects/{slug}", "/api/v1/projects/{slug}/tokens", "/api/v1/projects/{slug}/components", "/api/v1/projects/{slug}/test-event", "/api/v1/events", "/api/v1/events/groups", "/api/v1/events/{id}"]));
  expect(doc.components.securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
});
it("llms.txt links the guide and the MCP endpoint", …)
it("get_integration_guide returns the same text as /integrate.md", …)
```

- [ ] **Step 2: Run** → FAIL. **Step 3: Write the content and `buildOpenApi`.** **Step 4: Run** → PASS; typecheck → 0.
- [ ] **Step 5: Commit** `docs: integration guide, llms.txt, OpenAPI, Claude Code skill and README`.

---

### Task 9: adp points at Vigía

**Files (worktree `~/Documents/adp/.claude/worktrees/agent-a2070b3378083786e`, branch `feat/F4.2-observabilidad`):**
- Modify: `lib/observability/logError.ts` (`HUB_INGEST_URL` → `VIGIA_URL`, `HUB_INGEST_TOKEN` → `VIGIA_INGEST_TOKEN`; drop `HUB_PROJECT_SLUG` and the `project` field — the hub derives the project from the token; rename `HubEvent`/`sendToHub` to `VigiaEvent`/`sendToVigia`; comments say "Vigía" instead of "el hub"), `tests/unit/log-error.test.ts` (same renames; the `HUB_PROJECT_SLUG` test becomes "no manda `project`: lo deduce el token"), `.env.local.example`, `docs/ARCHITECTURE.md` (§ observability), `CHANGELOG.md`, `docs/FEATURES.md` (F4.2 row), `CLAUDE.md` (add the `## Vigía` block from the guide's template with adp's catalog: services `web`, `bot`, `email`, `api`, `cron` and the components already used in `logError` calls — collect them with `grep -rhoE "component: \"[^\"]+\"" app lib`).

- [ ] **Step 1:** Update the tests first; `npx vitest run tests/unit/log-error.test.ts tests/unit/errores.test.ts` → FAIL on the renamed names.
- [ ] **Step 2:** Apply the renames. **Step 3:** `npm run typecheck && npm run lint && npx vitest run tests/unit` → all PASS (unit tests do not need local Supabase).
- [ ] **Step 4: Commit** `feat(F4.2): reportar a Vigía (VIGIA_URL / VIGIA_INGEST_TOKEN)`. Do not push.

---

### Task 10: Local end-to-end, deploy, MCP registration (orchestrator, not a subagent)

- [ ] **Step 1:** In vigia: `.dev.vars` with a generated agent token, `npm run db:migrate:local`, `npm run dev` (port 8787). Create project `adp` via curl; put `VIGIA_URL=http://localhost:8787` + the `local` token in the adp worktree's `.env.local`; upsert adp's catalog.
- [ ] **Step 2:** Start adp dev, `curl -X POST localhost:3000/api/client-error -H 'content-type: application/json' -d '{"message":"vigia e2e","path":"/leads"}'`; expect `GET /api/v1/events?project=adp&since=10m` to show service `web`, component `client:/leads`, environment `development`.
- [ ] **Step 3: Deploy (spec §11 acceptance (0)).** `npx wrangler whoami` (if not logged in, ask Matías to run `! npx wrangler login`); `wrangler d1 create vigia` → put the id in `wrangler.jsonc`; `wrangler d1 migrations apply vigia --remote`; agent token saved to `~/.config/vigia/agent-token` (chmod 600) and `wrangler secret put AGENT_TOKEN`; `npm run deploy`; smoke: `/health`, `/integrate.md`, create projects `adp` and `turnos-medicos` on the deployed hub.
- [ ] **Step 4:** Repeat Step 2 against the deployed URL (acceptance (a)). Register the MCP server for Claude Code: `claude mcp add --scope user --transport http vigia <hub>/mcp --header "Authorization: Bearer <token>"`; `claude mcp list` shows it connected.
- [ ] **Step 5: Commit** the real `database_id` (not a secret) `chore: D1 database id for the deployed hub`.

### Task 11: Integration trial on turnos-medicos (acceptance (b))

- [ ] **Step 1:** Create a worktree of turnos-medicos on branch `feat/vigia` (never `main`).
- [ ] **Step 2:** Dispatch a fresh general-purpose agent (Sonnet — proving a mid-tier agent manages) whose prompt is only: the worktree path, the env var `VIGIA_AGENT_TOKEN=<token>`, "do not push, do not run production commands", and the one line **"Integrá Vigía en este proyecto: <hub>/integrate.md"**.
- [ ] **Step 3:** Verify independently: events from the app reporter (and, if `supabase functions serve` runs locally, from an Edge Function) are in the hub with the right service/component; the `## Vigía` block exists; production commands are listed, not executed; Sentry untouched.
- [ ] **Step 4:** Every place the agent hesitated, asked, or got something wrong is a guide bug: fix `content/integrate.md`, redeploy, commit `docs: integration guide fixes from the turnos-medicos trial`.
