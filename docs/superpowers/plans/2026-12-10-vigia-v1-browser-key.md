# Vigía v1 — Browser Key + v.js Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let sites without their own error relay (static sites, Astro on Workers, any page) report browser errors to Vigía with a public browser key and one `<script>` tag, without blowing the free-plan request budget.

**Architecture:**
- **Keys:** a `browser_keys` table holds hashed public keys (`vgb_…`), each with its allowed origins.
- **Endpoint:** a public `POST /api/v1/browser-events` accepts `text/plain` JSON, which is preflight-free and works with `sendBeacon`.
  - It checks the key and the `Origin`.
  - It rebuilds a short stack from frames the browser sent, keeping only frames it can validate.
  - It feeds the event through the existing browser path of `ingestEvents`: browser budget, 30 new issues a day, hub budget.
  - When the project's browser budget is spent, it answers with a pause header.
- **Script:** `v.js` is a Workers Static Asset, so serving it costs no Worker request or CPU. It listens for `error` and `unhandledrejection`, filters noise, sends at most 5 events per page load, and honours pauses.

**Tech Stack:** Cloudflare Workers + D1, Hono 4, zod 4, @modelcontextprotocol/server 2.3, vitest with @cloudflare/vitest-plugin, TypeScript.

**Spec:** `docs/superpowers/specs/2026-12-09-vigia-v1-design.md` §5.3 (browser key and `v.js`), §5.4 (budget), §5.8 (agent tools). Base branch: `feat/v1-hub-core`, which is deployed. Work on `feat/v1-browser-key`.

## Global Constraints

**Repo and process:**
- No new runtime dependencies. Migrations are additive only: add `0007_browser_keys.sql` and never edit 0001–0006.
- Never stage `src/lib/invisible.ts` or `test/boundary.test.ts`, and use explicit `git add` paths.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- No remote Cloudflare commands and no deploy. The controller deploys with the owner's OK.
- Public-repo hygiene: no personal URLs, names or slugs in tracked files. Examples use `shop` / `https://shop.example.com`.

**Browser keys:**
- Format: `vgb_` + 32 chars of `[A-Za-z0-9]`. Store only the SHA-256 hex of the full key, and show the key once on creation, like ingest tokens.
- Allowed origin patterns, 1 to 10 per key:
  - exact: `https://host[:port]`, no path, no trailing slash;
  - subdomain wildcard: `https://*.example.com`, which matches `https://a.example.com` and `https://a.b.example.com` but NOT `https://example.com`;
  - `http://localhost:*` only when given literally.

  Any other `http://` origin, a path, a query or a userinfo part is refused with 422.

**`POST /api/v1/browser-events`:**
- The body is `text/plain` (also accept `application/json`) and at most 8 KB; anything larger is refused with 413 before parsing.
- JSON shape: `{ key, message, frames?, path?, release?, environment?, kind? }`, where `kind` is `"error" | "unhandledrejection"`.
- Response codes:
  - 204 when accepted.
  - 400 for bad JSON or shape.
  - 403 `browser_key_invalid` for an unknown or revoked key, and 403 `origin_not_allowed` for an `Origin` that is missing or not allowed.
  - 429 when the browser, hub or minute limits refuse.
- Pause: every 403 and 429 answer carries `x-vigia-pause: <seconds>`, which is 3600 by default and Retry-After when that is larger.
- CORS: `access-control-allow-origin: <the request's Origin>` only when that Origin is allowed for the key, with `vary: origin`. Answer `OPTIONS` with 204 and `access-control-allow-methods: POST`, `access-control-allow-headers: content-type` and `access-control-max-age: 86400`, again only for allowed origins.
- Stored event:
  - service `web`, component `browser`, type `error`, severity `error`;
  - environment from the body, default `production`, cut by the existing rules;
  - metadata `{ origin: "client-error", path, kind, via: "browser-key" }`, so `isBrowserEvent()` classifies it as browser and the existing browser budget and caps apply unchanged.

**Frames:**
- At most 10 frames are kept. Each frame `{fn, file, line, col}` is kept only when:
  - `file` parses as a URL whose origin is the request's (allowed) Origin;
  - `line` and `col` are integers from 1 to 1,000,000;
  - `fn` matches `^[A-Za-z0-9_$.<>\[\] ]{0,80}$`, or is absent, in which case it is stored as `<anonymous>`.
- The stored stack is one line per kept frame: `    at ${fn} (${pathname}:${line}:${col})`, where the pathname has no query and no hash.
- Browser-key events keep this hub-built stack, cut to the existing MAX_STACK_CHARS. Events relayed through `/api/client-error` still keep no stack, and their behaviour is unchanged.

**`v.js`:**
- Served from the hub at `/v.js` as a Static Asset. It is under 3 KB unminified, has no dependencies, and is ES2017.
- Usage: `<script src="https://<hub>/v.js" data-key="vgb_..." data-release="..." data-env="production" defer></script>`.
- It sends with `navigator.sendBeacon(url, new Blob([json], {type: "text/plain"}))` and falls back to `fetch(url, {method: "POST", body: json, keepalive: true, mode: "cors", credentials: "omit"})`.
- Pause: after a fetch answer of 403 or 429, or an `x-vigia-pause` header, it sends nothing for that many seconds (3600 by default). The pause is stored in `localStorage["vigia-pause"]` as an epoch ms deadline. A `sendBeacon` answer can't be read, so the hub-side limits still apply.
- Filters out:
  - `Script error.`;
  - errors whose `filename` origin is not the page's origin;
  - `chrome-extension:`, `moz-extension:` and `safari-extension:` sources;
  - `ResizeObserver loop` messages;
  - a repeated message + path within one page load;
  - anything after the 5th send in a load.
- It parses up to 10 same-origin frames from `error.stack` (Chrome `at fn (url:l:c)` and Firefox/Safari `fn@url:l:c` formats).
- The message is at most 300 chars. The path is `location.pathname` only.
- Everything runs inside try/catch, and it never throws into the page.

## Review Focus

1. **A spoofed Origin from a non-browser client.** The key + Origin check passes, so the defense is the existing per-project browser budget (300/day, 20/min), the 30 new browser issues a day, and the hub budget. Test that 21 events in one minute get 429 + `x-vigia-pause`.
2. **A broken deploy on a busy site.** The project's browser day budget runs out. Every later beacon must be answered cheaply (the existing per-isolate refusal memo, no D1 write) with `x-vigia-pause`. Test that the answer after exhaustion costs no D1 write.
3. **A frame `file` from another origin, a `data:` URL, a huge line number or an `fn` with HTML or quotes.** Each such frame is dropped, never stored. Test each case.
4. **A revoked key keeps working from the per-isolate cache.** The cache must be at most 60 s, and revocation must take effect within that. Test with an injected clock.
5. **The CORS header leaking to a disallowed origin.** A disallowed Origin gets 403 with no `access-control-allow-origin`. Test it.

---

### Task 1: Browser keys — table, service, admin routes, MCP tools

**Files:**
- Create: `migrations/0007_browser_keys.sql`, `src/services/browser-keys.ts`, `src/routes/browser-keys.ts`, `test/browser-keys.test.ts`
- Modify: `src/index.ts` (mount), `src/mcp/tools.ts` (`create_browser_key`, `list_browser_keys`, `revoke_browser_key`, all admin-only), `src/lib/tokens.ts` (key generation and the `"bk"` id prefix), `test/helpers.ts` (add `browser_keys` to `TABLES_CHILDREN_FIRST` before `projects`), `test/mcp.test.ts` (tool lists)

**Interfaces:**
- Produces:
  - Table `browser_keys(id TEXT PK, project_id TEXT NOT NULL REFERENCES projects(id), key_hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL, allowed_origins TEXT NOT NULL /* JSON array */, created_at TEXT NOT NULL, revoked_at TEXT)`, with an index on `project_id`.
  - `parseOriginPattern(p: string): OriginPattern` (throws ApiError 422 with field `allowed_origins`).
  - `originAllowed(patterns: string[], origin: string): boolean`.
  - `createBrowserKey(db, slug, {label?, allowed_origins}): Promise<{id, key, label, allowed_origins, created_at}>`.
  - `listBrowserKeys(db, slug)`, which never returns the key or its hash.
  - `revokeBrowserKey(db, slug, id)`.
  - `findBrowserKey(db, key: string, now: Date): Promise<BrowserKeyRow | null>`, with a per-isolate cache keyed by the hash, a 60 s TTL and an injectable clock. A revoked or unknown key returns null.
- Routes: `POST /api/v1/projects/:slug/browser-keys`, `GET` the same path, and `DELETE /api/v1/projects/:slug/browser-keys/:id`. All are admin-only, so the read token gets 403.

- [ ] **Step 1: Write the failing tests.** Cover:
  - Create returns a key matching `^vgb_[A-Za-z0-9]{32}$`, and the stored hash is not the key.
  - List hides key and hash.
  - Revoke sets `revoked_at`.
  - The read token gets 403 on all three routes.
  - Origin patterns, accepted: `https://terraza.example.com`, `https://*.example.com`, `http://localhost:*`, `https://example.com:8443`.
  - Origin patterns, refused with 422: `http://example.com`, `https://example.com/`, `https://example.com/x`, `https://user@example.com`, `*.example.com`, `https://*`, an empty list and 11 patterns.
  - `originAllowed`: a wildcard matches deep subdomains and not the apex, and an exact pattern doesn't match another port.
  - `findBrowserKey` cache: after a revoke, a lookup at +59 s still finds the key and at +61 s returns null.
- [ ] **Step 2:** Run `npx vitest run test/browser-keys.test.ts` and expect it to FAIL.
- [ ] **Step 3:** Implement. Follow the existing token code (src/lib/tokens.ts, src/services/projects.ts) for generation and hashing, and the webhooks route for admin-only mounting.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expect a PASS with clean output.
- [ ] **Step 5:** Commit: `feat(browser-keys): public browser keys with allowed origins`.

### Task 2: `POST /api/v1/browser-events`

**Files:**
- Create: `src/routes/browser-events.ts`, `test/browser-events-route.test.ts`
- Modify: `src/services/browser-events.ts` (`validFrames(frames, origin): Frame[]` and `buildStack(frames): string`), `src/services/ingest.ts` (an `IngestOptions.browserStack?: string` that `reduceBrowserEvent` keeps instead of dropping the stack; relayed events are unchanged), `src/index.ts` (mount at `/api/v1/browser-events`, before the auth-guarded routes)

**Interfaces:**
- Consumes: `findBrowserKey` and `originAllowed` from Task 1, `ingestEvents(db, project, tokenId, body, now, opts)` and `hubDailyEvents(env)`.
- Produces: the route described in Global Constraints. Alerts go through the same `notify` `waitUntil` wiring as `routes/events.ts`, and browser alerts are already capped at 5 a day by notify.

- [ ] **Step 1: Write the failing tests.** Cover:
  - A valid key from an allowed Origin gets 204 with the ACAO header. The stored event is browser-source (`source: "browser"` in the issue and event views), has service `web` and component `browser`, a stack built from the valid frames only, and metadata `via: "browser-key"`.
  - An invalid key gets 403 `browser_key_invalid` + `x-vigia-pause`. A disallowed Origin gets 403 `origin_not_allowed`, with no ACAO and with a pause header. A missing Origin gets 403.
  - Body over 8 KB gets 413. Bad JSON gets 400.
  - `OPTIONS` from an allowed origin gets 204 with the CORS headers. From a disallowed origin it gets 403 with no ACAO.
  - Frames: the Review Focus #3 cases are dropped, and 12 valid frames are cut to 10.
  - Review Focus #1: the 21st event in a minute gets 429 + `x-vigia-pause` ≥ Retry-After.
  - Review Focus #2: after the browser day budget is exhausted, the next request is refused with no D1 write. Use the existing `meteredDb`-style helper.
  - A relayed `/api/v1/events` browser event still stores no stack (regression).
- [ ] **Step 2:** Run the file and expect it to FAIL.
- [ ] **Step 3:** Implement. Read the body with a size cap: check `content-length`, then cap the actual read. Parse JSON with zod. Look up the key, then check the Origin, then build the EventInput, then call `ingestEvents` with `{hubBudget, onAlerts, browserStack}`. Map ApiError 429s to 429 + pause, and keep error bodies short.
- [ ] **Step 4:** Run `npm test && npm run typecheck` and expect a PASS.
- [ ] **Step 5:** Commit: `feat(browser-events): keyed browser error endpoint with CORS, frames and pause`.

### Task 3: `v.js` as a Static Asset

**Files:**
- Create: `assets/v.js`, `test/v-js.test.ts`
- Modify: `wrangler.jsonc` and `wrangler.local.example.jsonc` (`"assets": { "directory": "./assets" }`, so only `/v.js` is a static file and the Worker still handles everything else), `test/scripts/wrangler-config.test.mjs` (example and template `assets` are equal)

**Interfaces:** the contract in Global Constraints → `v.js`.

- [ ] **Step 1: Write the failing tests.** `test/v-js.test.ts` loads `assets/v.js` as text through a Vite `?raw` import and runs it with `new Function("window","document","navigator","localStorage","fetch","location", src)` against stubs. Cover:
  - It reads `data-key`, `data-release` and `data-env` from `document.currentScript`.
  - An `error` event sends one beacon with the expected JSON (key, message ≤ 300 chars, path without query, frames parsed from a Chrome stack and from a Firefox stack, same-origin only, ≤ 10).
  - The filters each send nothing: Script error, a cross-origin filename, an extension source, ResizeObserver, a duplicate in the same load.
  - Only 5 sends per load.
  - The `fetch` fallback when `sendBeacon` is missing. A fetch answer of 429 with `x-vigia-pause: 120` stores a deadline about 120 s ahead and suppresses the next send.
  - A thrown error inside the stubs never escapes.
  - The file is under 3072 bytes.
- [ ] **Step 2:** Run it and expect it to FAIL.
- [ ] **Step 3:** Implement `assets/v.js` as an IIFE. The endpoint is derived from `document.currentScript.src`'s origin + `/api/v1/browser-events`.
- [ ] **Step 4:** Run `npm test && npm run typecheck`, and check that `npx wrangler deploy --dry-run --config wrangler.jsonc` lists the asset. A dry run makes no remote change.
- [ ] **Step 5:** Commit: `feat(v.js): browser error script served as a static asset`.

### Task 4: Docs for agents

**Files:** `content/integrate.md`, `content/llms.txt`, `src/openapi.ts`, `skills/vigia/SKILL.md`, `README.md`, `SECURITY.md` (create it if it's missing), `test/docs.test.ts`

- [ ] **Step 1: Write the failing docs test.** It expects `/llms.txt` and `/integrate.md` to mention `/api/v1/browser-events`, `create_browser_key`, `data-key`, `x-vigia-pause` and `origin_not_allowed`. It expects the OpenAPI document to have the three browser-key paths and the browser-events path.
- [ ] **Step 2:** Write a new integrate.md recipe, "Static site or any page without a server relay":
  1. `create_browser_key {slug, allowed_origins}`;
  2. add the script tag to the base layout;
  3. check it by triggering `setTimeout(() => { throw new Error("vigia check") })` from the console on the real site, then `list_issues`.

  Also note that Next apps keep `/api/client-error`, and may use `v.js` instead.
- [ ] **Step 3:** SECURITY.md gets the accepted risk: a spoofed key from a non-browser client can spend account requests, mitigated by the caps and the pause, and fixed by revoking and re-creating the key.
- [ ] **Step 4:** Run `npm run embed`, then `npm test && npm run typecheck`. Expect a PASS.
- [ ] **Step 5:** Commit: `docs: browser keys and v.js for agents`.

### Task 5 (controller, needs the owner's OK): deploy

Apply migration 0007 remotely, then deploy. Copy the `assets` block into the git-ignored `wrangler.local.jsonc` first. Smoke test:
- `GET /v.js` returns 200 with `content-type` javascript;
- a keyed event from an allowed Origin returns 204 and appears in `list_issues`;
- the same event from another Origin returns 403.
