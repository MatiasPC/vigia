# Vigía v1 · Plan 1: núcleo del hub (limpieza, presupuesto global, webhooks, monitores) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the hub into the part of v1 that runs on Cloudflare. It gets config with no personal data, a global budget that never exceeds the free plan, signed Standard Webhooks alerts, and built-in uptime monitors.

**Architecture:** The Hono Worker and D1 stay as they are. Four additive migrations are added (`0004`–`0007`). A per-minute cron runs the monitors and also does the existing purge at 03:17 UTC. Ingest and the cron report "transitions" (new issue, spike, monitor down or up, hub budget) to a notifier, which applies the dedupe and caps and signs each delivery. Every outbound `fetch` goes through an injectable `fetch` parameter, so tests never touch the network.

**Tech Stack:** TypeScript 6, Hono 4, zod 4, `@modelcontextprotocol/server` 2.3, D1, vitest 4 + `@cloudflare/vitest-plugin`, wrangler 4. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-09-vigia-v1-design.md` (sections 5.1, 5.2, 5.4, 5.6 partial, 5.8). The rules it cites from `docs/superpowers/specs/2026-12-09-vigia-paridad-sentry-design.md` (5.6, 5.8.1, 5.8.2, and the spike definition on line 121) also apply.

**Out of this plan:** browser key and `v.js` (Plan 2), the `create-vigia` installer, public repo, history rewrite and moving `docs/` (Plan 3), integrating Matías's projects (Plan 4).

## Global Constraints

- Free plan only. 10 ms CPU per invocation. 50 external subrequests per invocation. About 100,000 D1 rows written per day across the whole account. 5 crons per account: Vigía uses **one**.
- No new runtime dependencies. HMAC and base64 use Web Crypto (`crypto.subtle`) and `btoa`/`atob`.
- Migrations are additive only (Matías's hub already has data). Never touch the applied `0001`–`0003`.
- Every DB read an agent sees goes through `withNotice`. Any MCP tool that returns event text keeps `UNTRUSTED_EVENT_TEXT` in its description.
- New MCP tools are admin-only unless they are added to `READ_TOOLS` (`src/mcp/tools.ts`). Only `list_monitors` and `get_usage` are added there.
- Fixed values, copied from the spec:
  - `HUB_DAILY_EVENTS` defaults to 5000, configurable through the Worker var `HUB_DAILY_EVENTS`.
  - 200 exceptions per day across the hub.
  - 100 new server issues per project per day.
  - Title at most 300 chars.
  - Webhook timeout 5 s, one retry after ~2 s.
  - At most 5 deliveries per invocation; past that, a `digest`.
  - Last 100 deliveries kept per webhook.
  - 5 browser alerts per project per day.
  - 20 issue alerts per project per hour (`monitor.*` don't count toward it).
  - Spike: at least 5 events in the hour and at least 3× the hourly average of the previous 24 h, at most once per day per issue.
  - Monitor intervals 1/5/15/30/60 min, default 15. Default timeout 10,000 ms.
  - 20 monitors per minute. 45 fetches per pass (5 reserved for deliveries). At most 3 redirects.
  - Retry after ~5 s. Purge at 03:17 UTC.
- Only `environment = "production"` issues alert. Monitors always alert.
- The webhook `summary` is built **only from hub fields**: never the event message or title. Message and title go inside `untrusted`.
- Never stage `src/lib/invisible.ts` or `test/boundary.test.ts` (an uncommitted change that isn't part of this plan). Always `git add <explicit paths>`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Remote migrations and deploys to production only with Matías's explicit OK (Task 9).
- Run tests with `npm test`, typecheck with `npm run typecheck`. Both must be green at the end of every task.

## Review Focus

1. **Overlapping crons.** A pass that takes longer than 60 s overlaps the next one. The down/up transition must happen exactly once, using a conditional `UPDATE ... WHERE state != 'down' RETURNING`. Test in Task 7.
2. **Mixed batches.** A request with browser and server events that a project limit refuses: only the new server events of severity ≥ error get the exception, never the browser ones. Test in Task 4.
3. **A webhook that answers slowly or redirects.** Deliveries use `redirect: "manual"`: a 3xx counts as a failure and is not followed. The 5 s timeout cuts it off and the invocation finishes. Test in Task 5.
4. **Daylight saving and day boundaries.** All counter keys use UTC (`toISOString().slice(0,10)`). A day's counters never mix with the next day's. Tests use dates near 23:59 UTC in Tasks 2 and 6.
5. **Deleting a project or monitor with history.** Deleting a monitor deletes its incidents and leaves its issue as is. Test in Task 6.

---

## File Structure

| File | Responsibility |
|---|---|
| `wrangler.jsonc` (modify) | Public template: no `PUBLIC_URL`, placeholder `database_id`, cron `* * * * *`. |
| `wrangler.local.jsonc` (gitignored, Task 9) | Matías's real values. Written by the installer in Plan 3. |
| `scripts/wrangler-config.mjs` (create) | Picks `wrangler.local.jsonc` when it exists; used by `deploy` and `db:migrate:remote`. |
| `migrations/0004_hub_budget.sql` | `hub_usage`. |
| `migrations/0005_webhooks.sql` | `webhooks`, `webhook_deliveries`, `alert_counters`. |
| `migrations/0006_monitors.sql` | `monitors`, `monitor_incidents`, closing old `uptime` issues. |
| `src/services/hub-budget.ts` | Global counter, exceptions, and the daily hub alert marker. |
| `src/services/issue-cap.ts` (renames `browser-overflow.ts`) | Daily cap on new issues per source, plus the overflow issue. |
| `src/services/usage.ts` + `src/routes/usage.ts` | `GET /api/v1/usage`. |
| `src/lib/standard-webhooks.ts` | Secret generation and the Standard Webhooks signature. |
| `src/services/webhooks.ts` + `src/routes/webhooks.ts` | Webhook CRUD and `test_webhook`. |
| `src/services/notify.ts` | Alerts → rules → payloads → signed deliveries. |
| `src/services/monitors.ts` + `src/routes/monitors.ts` | Monitor CRUD, capacity and slots. |
| `src/services/monitor-runner.ts` | Cron pass: checks, classification, transitions. |
| `src/index.ts` | Mounts routes; `scheduled` runs monitors every minute and purges at 03:17. |

Shared types introduced in Task 3, used by Tasks 4–7, in `src/services/alerts.ts`:

```ts
export interface IssueTouch {
  issueId: string;
  projectId: string;
  isNew: boolean;
  fingerprint: string;
  environment: string | null;
  service: string;
  component: string;
  severity: Severity;
  source: "server" | "browser";
  title: string;
  eventCount: number;
  firstSeen: string;
  lastSeen: string;
  release: string | null;
}
export interface MonitorChange {
  monitorId: string;
  projectId: string;
  name: string;
  url: string;
  state: "down" | "up";
  reason: string | null;
  issueId: string | null;
  at: string;
}
export type PendingAlert =
  | { kind: "issue"; touch: IssueTouch }
  | { kind: "monitor"; change: MonitorChange }
  | { kind: "hub_budget"; day: string; budget: number };
```

---

### Task 1: Config with no personal data, and neutral examples

**Files:**
- Modify: `wrangler.jsonc`, `.gitignore`, `package.json`, `vitest.config.ts`, `test/transport.test.ts`, `test/scripts/wrangler-config.test.mjs`, `src/schemas.ts`, `src/mcp/tools.ts`, `src/http/body.ts`, `content/*.md`, `skills/vigia/SKILL.md`, `snippets/reporter.ts` (examples only), tests that use the slug `adp`.
- Create: `scripts/wrangler-config.mjs`, `wrangler.local.example.jsonc`.

**Interfaces:**
- Produces: `npm run deploy` and `npm run db:migrate:remote` use `wrangler.local.jsonc` when it exists, otherwise `wrangler.jsonc`. Tests see `PUBLIC_URL = "https://vigia.example.com"`.

- [ ] **Step 1: Update the tests first**

In `test/transport.test.ts`, `DEPLOYED_URL` becomes `"https://vigia.example.com"`. In `test/scripts/wrangler-config.test.mjs`:

```js
it("is a public template: no personal URL, placeholder database id", () => {
  expect(config.vars?.PUBLIC_URL).toBeUndefined();
  expect(config.d1_databases[0].database_id).toBe("00000000-0000-0000-0000-000000000000");
});
it("ignores the local config", () => {
  expect(readFileSync(new URL("../../.gitignore", import.meta.url), "utf8")).toMatch(/^wrangler\.local\.jsonc$/m);
});
it("finds no personal values anywhere tracked", () => {
  const out = execFileSync("git", ["grep", "-n", "-I", "-E", "matiasperaltacharro|b14110ce|essenza|turnos|terraza|opting|\\badp\\b", "--", ".", ":!docs", ":!package-lock.json"], { encoding: "utf8" }).trim();
  expect(out).toBe("");
});
```

The last test fails with `git grep` exit code 1 when nothing matches. Wrap it: a status 1 means empty.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run --project scripts`. Expected: FAIL, because `PUBLIC_URL` is defined and matches exist.

- [ ] **Step 3: Implement**

- `wrangler.jsonc`: drop `vars.PUBLIC_URL`. Set `database_id` to the all-zero UUID. Keep the current cron for now; Task 7 changes it.
- `wrangler.local.example.jsonc`: a copy with `<your-database-id>` and `"vars": {"PUBLIC_URL": "https://<your-worker>.workers.dev"}`.
- `.gitignore` gains `wrangler.local.jsonc`.
- `scripts/wrangler-config.mjs` prints `wrangler.local.jsonc` if it exists, else `wrangler.jsonc`.
- `package.json`:
  - `deploy`: `npm run embed && wrangler deploy --config $(node scripts/wrangler-config.mjs)`.
  - `db:migrate:remote`: `wrangler d1 migrations apply vigia --remote --config $(node scripts/wrangler-config.mjs)`.
- `vitest.config.ts`: stop reading `PUBLIC_URL` from wrangler and fix it at `https://vigia.example.com`.
- Swap example values everywhere:
  - slug `adp` → `shop`;
  - `https://adp-crm.vercel.app` → `https://shop.example.com`;
  - `ADP CRM` → `Shop`;
  - in tests, the slug `adp` → `shop`.
- Remove any mention of Hermes, essenza, etc. in `content/` and `skills/` if `git grep` finds one. Hermes can only appear as "e.g. an agent such as Hermes" in public docs. Add `hermes` to the grep only if nothing is left.

- [ ] **Step 4: Confirm everything is green**

Run: `npm test && npm run typecheck`. Expected: PASS, every test.

- [ ] **Step 5: Commit**

```bash
git add wrangler.jsonc wrangler.local.example.jsonc .gitignore package.json vitest.config.ts scripts/wrangler-config.mjs src content skills snippets test
git reset -q src/lib/invisible.ts test/boundary.test.ts
git commit -m "chore: public config template, neutral examples, local wrangler config

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Do **not** create `wrangler.local.jsonc` here (Task 9). Before Task 9, `npm run deploy` would use the template and fail: that is intended.

---

### Task 2: Global hub budget

**Files:**
- Create: `migrations/0004_hub_budget.sql`, `src/services/hub-budget.ts`, `test/hub-budget.test.ts`.
- Modify: `src/config.ts`, `src/env.ts`, `src/services/ratelimit.ts`, `src/services/ingest.ts`, `src/services/retention.ts`, `test/helpers.ts`.

**Interfaces:**
- Produces:
  - Table `hub_usage(day TEXT, key TEXT, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, key))`. Keys: `events`, `exceptions`, `over`.
  - `hubDailyEvents(env: Bindings): number`: positive integer var, otherwise `HUB_DAILY_EVENTS_DEFAULT`.
  - `LimitKind` gains `"hub_day"`. `consumeRateLimit(db, projectId, n, now, browser, hubBudget: number)`.
  - Refusal `429 hub_budget_exceeded`, with `retry-after` until 00:00 UTC.
  - `RateLimitDecision` refused with `limit: "hub_day"` and `firstOverBudget` true exactly once per day: the request that claims the `over` key.
  - `ingestEvents(db, project, tokenId, body, now, { hub, hubBudget, onAlerts })`, where `onAlerts?: (a: PendingAlert[]) => void`. Task 2 only emits `{kind: "hub_budget"}`.
- Config: `HUB_DAILY_EVENTS_DEFAULT = 5000`.

- [ ] **Step 1: Write the failing tests** (`test/hub-budget.test.ts`, using `api` and `resetDb` from helpers)

- `"refuses with hub_budget_exceeded once the hub's day total reaches the budget, across projects"`: two projects with a budget of 3 (passed through `ingestEvents` with `hubBudget: 3`). 2 events in A and 1 in B are accepted. The next one in either gets `ApiError` 429 with code `hub_budget_exceeded`.
- `"a refused request writes nothing to hub_usage"`: after the refusal, `SELECT count FROM hub_usage WHERE key='events'` = 3.
- `"emits one hub_budget alert per day"`: two refused requests call `onAlerts` with `[{kind:"hub_budget", day, budget:3}]` exactly once.
- `"keys by UTC day"`: with `now = 2026-12-09T23:59:30Z` the budget fills up, and with `2026-12-10T00:00:10Z` it accepts again.
- `"the route reads HUB_DAILY_EVENTS from env"`: `hubDailyEvents({HUB_DAILY_EVENTS:"7"} as Bindings)` = 7. `"abc"` and `"0"` give 5000.
- `"an accepted request writes at most N rows"`: with `meteredDb`, a 1-event request on a warm project writes ≤ 14 rows. Write the measured value into a comment in `config.ts` next to `HUB_DAILY_EVENTS_DEFAULT`, with the math (5000 × rows + 20000 purge ≤ 80% of 100000). If it doesn't fit, lower the default to the largest multiple of 500 that does, and note it.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run test/hub-budget.test.ts`. Expected: FAIL (`hub_usage` does not exist).

- [ ] **Step 3: Implement**

- The migration creates `hub_usage`.
- `consumeRateLimit` adds the hub condition to the same `INSERT ... WHERE` of the existing batch: `(SELECT count FROM hub_usage WHERE day = ? AND key = 'events') + n <= hubBudget`. It also adds a third batch statement that increments `hub_usage.events` **only if** the project insert went through. Use the same condition again, or `WHERE EXISTS` on the row just written; the implementer picks, but a refused request writes nothing.
- When the hub refuses, return `hub_day`. The order for "the longest-lasting" refusal becomes: hub day, project day, browser day, minute, browser minute.
- `claimHubOver(db, day)`: `INSERT ... ON CONFLICT DO NOTHING RETURNING`, like `claimOverMarker`.
- `ingestEvents` calls `onAlerts` before throwing.
- `routes/events.ts` passes `hubBudget: hubDailyEvents(c.env)` and an `onAlerts` that, for now, does nothing. Task 5 connects the notifier.
- `PURGE_STEPS` doesn't apply (no `project_id`). Add a dedicated `DELETE FROM hub_usage WHERE day < ?` with a 2-day cutoff to the purge run, before the steps, counting its `rows_written` toward the run.
- `test/helpers.ts`: add `hub_usage` to `TABLES_CHILDREN_FIRST`.

- [ ] **Step 4: Confirm they pass**

Run: `npm test && npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add migrations/0004_hub_budget.sql src/services/hub-budget.ts src/services/ratelimit.ts src/services/ingest.ts src/services/retention.ts src/routes/events.ts src/config.ts src/env.ts test/hub-budget.test.ts test/helpers.ts
git commit -m "feat(budget): global hub daily event budget shared by all projects

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Issues report what changed; cap on new issues; title and sample

**Files:**
- Create: `src/services/alerts.ts` (the shared types above), `test/issue-touch.test.ts`.
- Rename: `src/services/browser-overflow.ts` → `src/services/issue-cap.ts` (update imports).
- Modify: `src/services/issue-upsert.ts`, `src/services/ingest.ts`, `src/config.ts`.

**Interfaces:**
- Produces:
  - `issueUpsertStmts(...)` adds `RETURNING id, created_at = ?17 AS is_new, event_count, first_seen, last_seen, last_release, severity_rank, source, title` to each statement.
  - `storeEvents` builds `IssueTouch[]` from those results (the issue-upsert results start at index `counterStmts.length + insertStmts.length + 1`) and passes them to `onAlerts` as `{kind:"issue"}`.
  - `capNewIssues(db, projectId, events, now)` replaces `capBrowserIssues`. It runs **one** query and applies `BROWSER_NEW_ISSUES_PER_DAY = 30` to browser sources and `SERVER_NEW_ISSUES_PER_DAY = 100` to server sources.
  - The server overflow issue has service `vigia`, component `issue-overflow`, title `"Too many new issues today"`, one per (project, environment). The browser one keeps its current component and title (data already exists).
- Config: `SERVER_NEW_ISSUES_PER_DAY = 100`, `MAX_ISSUE_TITLE_CHARS = 300`.

- [ ] **Step 1: Write the failing tests**

- `"reports a new issue once, then as existing"`: the first ingest of a fingerprint gives a touch with `isNew: true`, `eventCount: 1`. The second gives `isNew: false`, `eventCount: 2`.
- `"a batch with two fingerprints reports two touches in order"`.
- `"caps new server issues at 100 per project per day; the rest go to one overflow issue"`: seed 100 server issues by SQL with `created_at` today. The next new event creates/increments an issue with component `issue-overflow` and title `Too many new issues today`. A known fingerprint is unaffected.
- `"browser and server caps are independent"`: 30 browser issues today don't block a new server issue.
- `"cuts the title to 300 chars"`: a 1000-char message gives `length(title) = 300`.
- `"does not refresh the sample once the project's stored bytes are spent"`: seed `rate_limits` `day:<today>` `stored_bytes` ≥ the cap. A new event increments `event_count` but `sample` stays the same.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run test/issue-touch.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement**

- In the upsert:
  - title: `substr(<title>, 1, 300)`, with the cut done in TS before binding;
  - sample: the condition `excluded.last_seen >= last_seen AND COALESCE((SELECT stored_bytes FROM rate_limits WHERE project_id = ?2 AND minute = ?19), 0) < ?20`, with `?19` = `dayRowKey(now)` and `?20` = `STORED_BYTES_PER_PROJECT_PER_DAY`. For a new row with no budget left, insert `sample = NULL`.
- `capNewIssues` generalizes the current query. The `COUNT(*)` splits by `source`, and only events from the source over its own cap overflow.

- [ ] **Step 4: Confirm they pass**

Run: `npm test && npm run typecheck`. Expected: PASS. The `issues-ingest` and `browser` tests still pass after the rename.

- [ ] **Step 5: Commit**

```bash
git add src/services/alerts.ts src/services/issue-cap.ts src/services/issue-upsert.ts src/services/ingest.ts src/config.ts test/issue-touch.test.ts test/issues-ingest.test.ts test/browser.test.ts
git rm -q --cached src/services/browser-overflow.ts 2>/dev/null || true
git commit -m "feat(issues): report issue touches, cap new server issues, bound title and sample

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Exception: a new problem is never lost

**Files:**
- Modify: `src/services/hub-budget.ts`, `src/services/ingest.ts`, `src/config.ts`.
- Test: `test/hub-budget.test.ts` (add cases).

**Interfaces:**
- Consumes: `issueUpsertStmts` (Task 3), `hub_usage` (Task 2).
- Produces: `admitNewIssuesPastLimit(db, project, prepared, now): Promise<IssueTouch[]>`. Config: `HUB_EXCEPTIONS_PER_DAY = 200`.

- [ ] **Step 1: Write the failing tests**

- `"a refused request still opens an issue for a new server error and reports it"`: the project's daily budget is spent (seed `rate_limits`). An event with severity `error` and a new fingerprint gets 429 `daily_budget_exceeded`. Even so: an issue now exists with `event_count = 1`, there is no row in `events`, and `onAlerts` received `{kind:"issue", touch:{isNew:true}}`.
- `"applies to minute and hub refusals too"`: the same for `rate_limited` and `hub_budget_exceeded`.
- `"not for known fingerprints, warnings, or browser events"`: on refusal, a known fingerprint does not increment, a `warning` creates nothing, and a browser event (`metadata.origin = "client-error"`) creates nothing. Also cover a mixed batch.
- `"stops at 200 per hub per day"`: seed `hub_usage.exceptions = 200`; a new error creates nothing.
- `"costs one D1 read when nothing qualifies"`: with `meteredDb`, a refused request of `info` events runs no extra statement.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run test/hub-budget.test.ts`. Expected: the new cases FAIL.

- [ ] **Step 3: Implement**

- On refusal with `limit` in `{day, minute, hub_day}`:
  - `prepare()` the events and filter for `!browser && severityRank ≥ severityRank("error")`;
  - if there are none, return `[]` with no query;
  - otherwise, **one** query: known fingerprints, plus `hub_usage.exceptions` for today;
  - then **one** batch: `issueUpsertStmts` for the allowed new ones, plus an increment of `exceptions` by that number.
- Pass the touches to `onAlerts`, then throw the original 429.

- [ ] **Step 4: Confirm they pass**

Run: `npm test && npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/hub-budget.ts src/services/ingest.ts src/config.ts test/hub-budget.test.ts
git commit -m "feat(budget): new server errors still open an issue past project and hub limits

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Webhooks: signing, CRUD and delivery

**Files:**
- Create:
  - `migrations/0005_webhooks.sql`
  - `src/lib/standard-webhooks.ts`
  - `src/services/webhooks.ts`
  - `src/routes/webhooks.ts`
  - `test/standard-webhooks.test.ts`
  - `test/webhooks.test.ts`
- Modify:
  - `src/index.ts`
  - `src/mcp/tools.ts`
  - `src/schemas.ts`
  - `src/lib/tokens.ts` (`newId` accepts `"whk"`, `"msg"`)
  - `src/config.ts`
  - `test/helpers.ts`

**Interfaces:**
- Tables:
  - `webhooks(id, url, secret, events TEXT JSON, project_id NULL REFERENCES projects, created_at, disabled_at)`;
  - `webhook_deliveries(id TEXT PK /* msg_... = webhook-id */, webhook_id, type, status CHECK(delivered|failed|skipped), http_status INTEGER NULL, attempts INTEGER, error TEXT NULL, created_at)` with an index on `(webhook_id, created_at)`;
  - `alert_counters(project_id, key, count, PRIMARY KEY(project_id, key))`, used by Task 6.
- `generateWebhookSecret(): string` → `whsec_` + base64 of 32 random bytes.
- `signStandardWebhook(secret, msgId, timestampSeconds, body): Promise<string>` → `v1,<base64 HMAC-SHA256(base64decode(secret without whsec_), `${msgId}.${ts}.${body}`)>`.
- `deliver(db, hook: WebhookRow, type: AlertType, payload: object, opts: { fetch: typeof fetch; now: Date; budget: FetchBudget }): Promise<DeliveryStatus>`:
  - POSTs JSON with `content-type: application/json` and the headers `webhook-id`, `webhook-timestamp`, `webhook-signature`;
  - `redirect: "manual"`, `AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)`;
  - a 2xx is `delivered`;
  - on a network error or 5xx, one retry after `WEBHOOK_RETRY_DELAY_MS`, if the budget allows;
  - 3xx or 4xx is `failed` with no retry;
  - writes one row to `webhook_deliveries` and deletes the ones past the 100th for that webhook, in one batch.
- `FetchBudget`: `{ remaining: number }`, mutable. Each fetch subtracts 1, and with 0 no fetch happens: the delivery becomes `skipped`.
- `AlertType = "issue.new" | "issue.spike" | "monitor.down" | "monitor.up" | "hub.budget" | "test" | "digest" | "notice"`. Subscribable types (`events` on a webhook) are the first six; `digest` and `notice` go to every webhook that subscribes to at least one type they contain (`notice` counts as `issue.new`).
- REST (admin, `requireAgent`; reads also admin because they hold no secret, but they're metadata of the hub owner):
  - `POST /api/v1/webhooks {url, events?, project?}` → 201 `{webhook, secret}` (secret shown only here);
  - `GET /api/v1/webhooks` (no secret, with `last_delivery`);
  - `DELETE /api/v1/webhooks/:id`;
  - `POST /api/v1/webhooks/:id/test` → `{status, http_status}`;
  - `GET /api/v1/webhooks/:id/deliveries?limit=20`.
  - `url` must be `https:` (`invalid_url` otherwise). At most `MAX_WEBHOOKS = 20` active (`409 webhook_limit`).
- MCP (admin): `create_webhook`, `list_webhooks`, `delete_webhook`, `test_webhook`.
- Config: `WEBHOOK_TIMEOUT_MS = 5000`, `WEBHOOK_RETRY_DELAY_MS = 2000`, `WEBHOOK_DELIVERIES_KEPT = 100`, `MAX_WEBHOOKS = 20`.

- [ ] **Step 1: Write the failing tests**

`test/standard-webhooks.test.ts`, using the reference vector from the Standard Webhooks spec/libraries (svix):

```ts
it("matches the Standard Webhooks reference vector", async () => {
  const sig = await signStandardWebhook(
    "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
    "msg_p5jXN8AQM9LWM0D4loKWxJek",
    1614265330,
    '{"test": 2432232314}',
  );
  expect(sig).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
});
it("generates whsec_ secrets of 32 random bytes", () => {
  const s = generateWebhookSecret();
  expect(s).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
  expect(generateWebhookSecret()).not.toBe(s);
});
```

If the vector doesn't match, check it against the official `standardwebhooks` library before touching the code: the vector is the contract.

`test/webhooks.test.ts`:

- `"creates a webhook and shows the secret once"`: POST gives 201 with `secret`; GET lists without `secret`.
- `"rejects http urls and a 21st webhook"`.
- `"read token cannot list or create webhooks"`: `vgr_` gets 403.
- `"test delivers a signed request"`, with a fake `fetch` that captures the request:
  - verify `webhook-id` starts with `msg_`;
  - recompute the signature with `signStandardWebhook` from the captured body and compare;
  - `status: "delivered"`;
  - a row in `webhook_deliveries`.

  The route test uses `deliver` directly with an injected fetch, because routes use the global `fetch`. The route-level test checks that `/test` against `https://receiver.invalid/` responds `{status:"failed"}` without throwing.
- `"retries once on 5xx, not on 4xx or 3xx"`: a fake answering 503 then 200 gives `delivered`, `attempts: 2`. A fake answering 302 gives `failed`, `attempts: 1`, and 1 fetch.
- `"times out after 5 s"`: a fake that never resolves until the signal aborts gives `failed` with `error: "timeout"`. Use the fake's own abort signal so the test doesn't take 5 s: pass `WEBHOOK_TIMEOUT_MS` as an injectable option to `deliver`, with a test value of 50.
- `"keeps the last 100 deliveries per webhook"`.
- `"skips without fetching when the budget is spent"`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run test/standard-webhooks.test.ts test/webhooks.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** following the interfaces. The base64 decoding of the secret is standard base64 (with padding).

- [ ] **Step 4: Confirm they pass**

Run: `npm test && npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add migrations/0005_webhooks.sql src/lib/standard-webhooks.ts src/lib/tokens.ts src/services/webhooks.ts src/routes/webhooks.ts src/index.ts src/mcp/tools.ts src/schemas.ts src/config.ts test/standard-webhooks.test.ts test/webhooks.test.ts test/helpers.ts
git commit -m "feat(webhooks): Standard Webhooks signing, webhook CRUD, logged deliveries

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Notifier: rules, payloads and connection to ingest

**Files:**
- Create: `src/services/notify.ts`, `test/notify.test.ts`.
- Modify: `src/routes/events.ts`, `src/routes/projects.ts` (test-event), `src/mcp/tools.ts` (`send_test_event` also notifies), `src/services/retention.ts`, `src/config.ts`.

**Interfaces:**
- Consumes: `PendingAlert` (Task 3), `deliver` and `FetchBudget` (Task 5).
- Produces: `notify(env: Bindings, alerts: PendingAlert[], opts: { fetch?: typeof fetch; now?: Date; budget?: FetchBudget; hubUrl: string }): Promise<NotifyReport>` where `NotifyReport = { sent: number; failed: number; skipped: number; suppressed: number }`.
- Payload (JSON, English):

```json
{
  "type": "issue.new",
  "timestamp": "2026-12-09T10:00:00.000Z",
  "hub": "https://vigia.example.com",
  "project": "shop",
  "summary": "[error] shop · api/checkout: new error in production (server)",
  "issue": {
    "id": "iss_…",
    "service": "api",
    "component": "checkout",
    "severity": "error",
    "source": "server",
    "environment": "production",
    "count": 1,
    "first_seen": "…",
    "last_seen": "…",
    "release": null,
    "url": "https://vigia.example.com/api/v1/issues/iss_…"
  },
  "untrusted": { "title": "TypeError: x is undefined" }
}
```

  - `monitor.*` carries `monitor: {id, name, url, state, reason, issue_id}`, with no `untrusted`. Summary: `[down] shop · www: https://www.shop.example.com is down (timeout)` / `[up] shop · www: https://www.shop.example.com is back up`.
  - `issue.spike`: summary `… · spike: N events in the last hour`.
  - `hub.budget`: `[warning] hub: daily budget of N events reached; events are refused until 00:00 UTC`.
  - `digest`: `{type:"digest", summary:"N alerts", items:[<payloads without hub>]}`.
  - `notice`: `{type:"notice", project, summary}` with `notice.kind` `browser_cap` (`shop: more than 5 browser errors today; see list_issues`) or `hourly_cap` (`shop: more than 20 issue alerts this hour; muted until HH:00 UTC`).
- Rules, in order:
  1. **`issue` touches:**
     - A touch with `service === "uptime"` is always dropped: monitors alert as `monitor.*`, never as `issue.new`.
     - `isNew` + (`environment === "production"` **or** `service === "vigia"`, the hub's own alerts, which have no environment) + severity ≥ `error` gives `issue.new`.
     - `!isNew` + production gives a spike candidate.
     - Everything else is dropped (`suppressed++`).
  2. **Spike.** One query over the candidates (counters for the current hour and the previous 24 h). It applies when `cur ≥ SPIKE_MIN_COUNT (5)`, `cur ≥ SPIKE_FACTOR (3) × prev24/24`, and `json_extract(last_notified,'$.spike') != today`. Mark `last_notified = json_set(last_notified,'$.spike', today)` with a conditional UPDATE: whoever wins sends.
  3. **Browser** (`source === "browser"`, `issue.new` only): counter `alert_counters(project, "<day>|browser")`. The 1st–5th send; the 6th turns into one `notice browser_cap`; from the 7th on, `suppressed`.
  4. **Hourly cap** for issues (`issue.new`, `issue.spike`, browser notice): counter `"<YYYY-MM-DDTHH>|issues"`. The 1st–20th send, the 21st turns into `notice hourly_cap`, and the rest are `suppressed`. `monitor.*` and `hub.budget` don't count.
  5. **Routing:** each message goes to the active webhooks whose `project_id` is null or matches, and whose `events` include the type.
  6. **Digest:** if the total number of (webhook, message) pairs is > `MAX_DELIVERIES_PER_INVOCATION (5)`, each webhook gets **one** `digest` with all its messages. If there are still > 5 webhooks, the ones past the 5th are recorded as `skipped` without fetching.
- Each counter increment is one upsert `RETURNING count`, all in a single batch before sending.
- `issue.new` also records `last_notified = json_set(last_notified,'$.new', now)`.
- Wiring: `routes/events.ts` collects alerts in `onAlerts` and calls `c.executionCtx.waitUntil(notify(c.env, alerts, {hubUrl: baseUrl(c)}))` when there are any. Errors inside `notify` are logged with `logError("notify_failed", …)` and never propagate.
- Retention: a `DELETE FROM alert_counters WHERE key < ?` with a 2-day cutoff (the keys start with the date) in the purge run.
- Config: `MAX_DELIVERIES_PER_INVOCATION = 5`, `BROWSER_ALERTS_PER_DAY = 5`, `ISSUE_ALERTS_PER_HOUR = 20`, `SPIKE_MIN_COUNT = 5`, `SPIKE_FACTOR = 3`.

- [ ] **Step 1: Write the failing tests** (`test/notify.test.ts`, fake `fetch` that records the requests and answers 200)

- `"new production error → one issue.new with a hub-only summary"`: the summary does not contain the event message. `untrusted.title` does.
- `"non-production, info/warning and existing issues do not alert"`.
- `"the hub's own budget alert (service vigia, no environment) does alert; an uptime touch does not"`.
- `"500 identical events alert once"`: ingest 500 events (10 batches of 50, with `RATE_LIMIT_PER_MINUTE` avoided by moving `now` one minute per batch) and collect alerts. The total is exactly 1 `issue.new` (Spec, criterion 5). The spike may fire once and only once: assert `≤ 1` spike.
- `"spike fires once per day"`: seed counters for 24 h at 1 per hour and 6 in the current hour, giving a spike. A second notify the same day gives nothing.
- `"browser: 5 alerts, then one notice, then silence"`: 8 new browser issues give 5 `issue.new` + 1 `notice browser_cap`.
- `"hourly cap: 20 then one notice; monitors still go out"`.
- `"more than 5 deliveries become one digest per webhook"`: 2 webhooks × 4 alerts gives 2 fetches of type `digest`, each with 4 items.
- `"project-scoped webhook only gets its project; events filter applies"`.
- `"route wiring: ingest schedules notify via waitUntil"`: call `app.fetch(req, env, ctx)` with `ctx.waitUntil` capturing promises and a registered webhook at `https://receiver.invalid/`. After `await Promise.all(captured)`, there is a `failed` row in `webhook_deliveries`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run test/notify.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** following the rules above.

- [ ] **Step 4: Confirm they pass**

Run: `npm test && npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/notify.ts src/routes/events.ts src/routes/projects.ts src/mcp/tools.ts src/services/retention.ts src/config.ts test/notify.test.ts
git commit -m "feat(alerts): notifier with production-only, spike, browser and hourly caps, digest

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Monitors: data, CRUD and capacity

**Files:**
- Create: `migrations/0006_monitors.sql`, `src/services/monitors.ts`, `src/routes/monitors.ts`, `test/monitors.test.ts`.
- Modify: `src/index.ts` (mount at `/api/v1/projects/:slug/monitors`), `src/mcp/tools.ts`, `src/schemas.ts`, `src/lib/tokens.ts` (`"mon"`), `src/config.ts`, `test/helpers.ts`.

**Interfaces:**
- Tables:
  - `monitors(id, project_id REFERENCES projects, name, url, interval_minutes CHECK(IN 1,5,15,30,60), slot INTEGER, expect_status INTEGER NULL, timeout_ms INTEGER, state CHECK(unknown|up|down) DEFAULT 'unknown', suspect_at TEXT NULL, last_change_at TEXT NULL, last_error TEXT NULL, created_at, disabled_at NULL, UNIQUE(project_id, name))`;
  - `monitor_incidents(id, monitor_id, project_id, down_at, up_at NULL, reason)` with an index on `(project_id, down_at)`.
- The migration also runs `UPDATE issues SET status='resolved', resolved_at=<now>, resolved_by='migration', updated_at=<now> WHERE service='uptime' AND status='open'` (SQLite: `strftime('%Y-%m-%dT%H:%M:%fZ','now')`).
- `upsertMonitor(db, slug, name, input: {url, interval_minutes?, expect_status?, timeout_ms?}): Promise<{monitor: MonitorView, created: boolean}>`:
  - `name` uses the component charset;
  - `url` is http or https;
  - `timeout_ms` from 1000 to 30000.
- `listMonitors(db, slug?)`: each `MonitorView` carries `recent_incidents` (the last 5).
- `deleteMonitor(db, slug, name)` deletes its incidents and leaves the issue as is.
- **Slot and capacity:**
  - `due(minuteEpoch, interval, slot) = minuteEpoch % interval === slot`, where `minuteEpoch = floor(epochMs / 60000)`.
  - Load per minute `m ∈ [0,60)` = number of active monitors with `m % interval === slot`. 60 is divisible by every interval, so the pattern repeats every hour.
  - Creating (or changing the interval) picks the `slot ∈ [0, interval)` that minimizes the maximum load over its minutes.
  - If that maximum + 1 > `MONITORS_PER_MINUTE (20)`, respond `409 monitor_capacity` with `{checks_per_hour_used, checks_per_hour_capacity: 1200, hint}`.
- REST (admin to write, `requireAgent`):
  - `GET /api/v1/projects/:slug/monitors` (read token allowed);
  - `PUT /api/v1/projects/:slug/monitors/:name`;
  - `DELETE /api/v1/projects/:slug/monitors/:name`.
- MCP: `list_monitors` (read, in `READ_TOOLS`), `upsert_monitor`, `delete_monitor`.
- Config: `MONITOR_INTERVALS = [1,5,15,30,60]`, `MONITOR_DEFAULT_INTERVAL = 15`, `MONITOR_DEFAULT_TIMEOUT_MS = 10000`, `MONITORS_PER_MINUTE = 20`.

- [ ] **Step 1: Write the failing tests**

- `"creates and updates a monitor (PUT is idempotent)"`.
- `"validates name, url, interval and timeout"`.
- `"spreads slots: 15 monitors at 15 min use 15 different minutes"`.
- `"refuses the monitor that would exceed 20 checks in some minute"`: 20 monitors at 1 minute fill every minute, so the 21st at 60 gets 409 `monitor_capacity`.
- `"read token can list, cannot write"`.
- `"delete removes incidents, keeps the issue"`.
- `"migration closes old open uptime issues"`: apply `0006` on a DB with an open `uptime` issue (use the pattern in `test/issues-migration.test.ts`); it ends `resolved` with `resolved_by = 'migration'`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run test/monitors.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** following the interfaces.

- [ ] **Step 4: Confirm they pass**

Run: `npm test && npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add migrations/0006_monitors.sql src/services/monitors.ts src/routes/monitors.ts src/index.ts src/mcp/tools.ts src/schemas.ts src/lib/tokens.ts src/config.ts test/monitors.test.ts test/helpers.ts
git commit -m "feat(monitors): monitor CRUD with interval slots and per-minute capacity

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: Monitor pass in the cron, and usage

**Files:**
- Create: `src/services/monitor-runner.ts`, `src/services/usage.ts`, `src/routes/usage.ts`, `test/monitor-runner.test.ts`, `test/usage.test.ts`.
- Modify: `src/index.ts`, `wrangler.jsonc`, `test/scripts/wrangler-config.test.mjs`, `src/services/ingest.ts` (export `storeHubEvents`), `src/mcp/tools.ts`, `src/config.ts`.

**Interfaces:**
- Consumes: `notify` (Task 6), monitors (Task 7), `issueUpsertStmts` through `storeHubEvents`.
- Produces:
  - `checkUrl(url, opts: {fetch, timeoutMs, expectStatus, budget: FetchBudget}): Promise<{ok: true, status} | {ok: false, reason: string}>`:
    - redirects by hand, at most 3, each hop subtracting from the budget;
    - `reason` ∈ `dns | tls | timeout | connection | http <code>`;
    - classification:
      - thrown error: `/dns|resolve|ENOTFOUND|name.*not.*resolved/i` → `dns`; `/certificate|tls|ssl|handshake/i` → `tls`; `AbortError`/`TimeoutError` → `timeout`; anything else → `connection`;
      - status: 530 → `dns`; 525/526 → `tls`; anything else outside success → `http <code>`;
      - success = `expectStatus` if set, else 2xx/3xx after the last hop.
  - `runMonitorPass(env, now, opts: {fetch?, hubUrl, sleep?}): Promise<PassReport>`:
    1. Load the due monitors: `suspect_at IS NOT NULL` first, then `due(...)`, up to 20. One query: `WHERE disabled_at IS NULL AND (suspect_at IS NOT NULL OR (?1 % interval_minutes) = slot)`.
    2. Check them in groups of 6 while `budget.remaining ≥ 4 + 5` (45 for checks).
    3. A failure gets an immediate retry after `sleep(MONITOR_RETRY_DELAY_MS)` if the budget allows. Otherwise, `UPDATE monitors SET suspect_at = now` (the next pass confirms it).
    4. **Down transition:** `UPDATE monitors SET state='down', last_change_at=?, last_error=?, suspect_at=NULL WHERE id=? AND state != 'down' RETURNING id`. Only if it returns a row:
       - insert an incident;
       - `storeHubEvents(db, project, events, now): Promise<IngestResult>` (exported from ingest: `storeEvents` with `pastStorageCap: true`, no rate limit, **without** `onAlerts`), called with `[{service:"uptime", component:name, type:"error", severity:"critical", message:`${name} is down`, environment:"production", metadata:{reason, url}}])`, which opens or reopens the issue (the existing upsert rules count it as a regression);
       - emit `{kind:"monitor", change}`.
    5. **Up transition:** `... SET state='up' ... WHERE id=? AND state != 'up' RETURNING id, (state_before)`. If it was `down`:
       - close the incident;
       - `UPDATE issues SET status='resolved', resolved_at=?, resolved_by='vigia-monitor', updated_at=? WHERE project_id=? AND fingerprint=? AND status='open'`;
       - emit `monitor.up`.

       From `unknown` → `up` there is no alert. A success with `suspect_at` set clears `suspect_at`.
    6. `notify(env, alerts, {budget, fetch, hubUrl})` with the remaining budget (≥ 5 guaranteed).
    7. If there were more due monitors than were checked, `console.warn("monitor_backlog", n)`.

    `PassReport = {checked, down, up, suspect, backlog, fetches}`.
  - `scheduled`: always runs `runMonitorPass`. If `now` is 03:17 UTC, it also runs `dailyPurge`. `hubUrl` = `env.PUBLIC_URL` or `"https://vigia.invalid"` (alerts carry the URL; without `PUBLIC_URL` the payloads point there, which is documented).
  - `wrangler.jsonc`: `"triggers": {"crons": ["* * * * *"]}`. The config test expects exactly that.
  - `GET /api/v1/usage` + MCP `get_usage` (read):
    - `{day, hub:{events, budget, exceptions, exceptions_budget}, projects:[{slug, events, budget, browser, browser_budget, stored_bytes}], monitors:{active, checks_per_hour, capacity_per_hour:1200, busiest_minute_load, capacity_per_minute:20}, deliveries_today:{delivered, failed, skipped}}`;
    - with `withNotice`.
- Config: `MONITOR_PASS_MAX_FETCHES = 45`, `SUBREQUESTS_PER_INVOCATION = 50`, `MONITOR_MAX_REDIRECTS = 3`, `MONITOR_RETRY_DELAY_MS = 5000`, `MONITOR_PARALLEL = 6`, `PURGE_AT_UTC = "03:17"`.

- [ ] **Step 1: Write the failing tests** (`test/monitor-runner.test.ts`, fake `fetch` driven by a URL → response/error map, `sleep` that returns immediately)

- `"down after a failed check and a failed retry: one monitor.down, one incident, one open uptime issue"`.
- `"a failed check followed by a successful retry stays up, no alert"`.
- `"recovers: one monitor.up, incident closed, issue resolved by vigia-monitor"`.
- `"a second outage reopens the same issue with regression_count 1"`.
- `"first success from unknown does not alert"`.
- `"classifies reasons"`: a thrown `TypeError("DNS lookup failed")` gives `dns`; status 526 gives `tls`; AbortError gives `timeout`; 503 gives `http 503`.
- `"follows at most 3 redirects and counts each against the budget"`.
- `"never exceeds 45 check fetches and leaves ≥5 for deliveries"`: 20 monitors that all fail with 3 redirects each. Total fetches ≤ 50, and the deliveries happen (`digest`).
- `"without budget for the retry, marks suspect and confirms on the next pass, first in line"`.
- `"overlapping passes alert once"`: two `runMonitorPass` in parallel on the same failing monitor give exactly one `monitor.down`.
- `"runs only due monitors"`: a monitor with interval 15 and slot 3 is checked at `minuteEpoch % 15 === 3` and not at the next minute.
- `"scheduled purges only at 03:17 UTC"`: call the `scheduled` handler with `scheduledTime` 03:17 and 03:18 (spying on `purgeExpired` through its effect: an expired event that disappears only at 03:17).

`test/usage.test.ts`:

- `"reports hub, project, monitor and delivery counters for today"`.
- `"read token can read usage"`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `npx vitest run test/monitor-runner.test.ts test/usage.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** following the interfaces.

- [ ] **Step 4: Confirm everything passes**

Run: `npm test && npm run typecheck`. Expected: PASS, including `wrangler-config`.

- [ ] **Step 5: Commit**

```bash
git add src/services/monitor-runner.ts src/services/usage.ts src/routes/usage.ts src/index.ts wrangler.jsonc test/scripts/wrangler-config.test.mjs src/services/ingest.ts src/mcp/tools.ts src/config.ts test/monitor-runner.test.ts test/usage.test.ts
git commit -m "feat(monitors): per-minute cron pass with budgeted checks, transitions and alerts; usage endpoint

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Docs for agents, and the deploy to Matías's hub

**Files:**
- Modify: `src/openapi.ts`, `content/llms.txt`, `content/integrate.md`, `skills/vigia/SKILL.md`, `README.md`, `test/docs.test.ts`.
- Create (not committed): `wrangler.local.jsonc` with Matías's values (`database_id` `b14110ce-c288-45a4-800e-6760680b15de`, `PUBLIC_URL` `https://vigia.matiasperaltacharro.workers.dev`).

**Interfaces:**
- `docs.test.ts` checks that OpenAPI includes `/api/v1/webhooks`, `/api/v1/webhooks/{id}/test`, `/api/v1/projects/{slug}/monitors`, `/api/v1/projects/{slug}/monitors/{name}` and `/api/v1/usage`. It also checks that `llms.txt` mentions `create_webhook`, `upsert_monitor`, `get_usage` and the Standard Webhooks headers.

- [ ] **Step 1: Write the failing docs test**

- [ ] **Step 2: Run it and confirm it fails**

Run: `npx vitest run test/docs.test.ts`. Expected: FAIL.

- [ ] **Step 3: Document**

- OpenAPI with the new routes and their errors (`monitor_capacity`, `webhook_limit`, `hub_budget_exceeded`).
- `llms.txt`: an "Alerts" section with the payload, the headers, how to verify the signature, and a pointer to the Standard Webhooks libraries. A "Monitors" section with intervals and capacity.
- `integrate.md`: a final step "add a monitor per public URL/subdomain (`upsert_monitor`)".
- `SKILL.md`: the same, briefly.
- README: one line per feature.

- [ ] **Step 4: Confirm everything passes, then commit**

Run: `npm test && npm run typecheck`. Expected: PASS.

```bash
git add src/openapi.ts content skills README.md test/docs.test.ts
git commit -m "docs: alerts, monitors and usage for agents

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 5: Deploy to the hub. STOP and ask Matías for OK before running this step.**

```bash
npm run db:migrate:remote   # 0004–0006, additive
npm run deploy
curl -s https://vigia.matiasperaltacharro.workers.dev/health
```

Smoke test with the admin token:

- `GET /api/v1/usage`;
- `PUT` a monitor `vigia-health` over `/health` on the hub itself, at 1 minute;
- wait 2 minutes and check that `GET .../monitors` shows `state: "up"`;
- delete it;
- check with `wrangler tail` that the scheduled invocations finish under 10 ms of CPU.
