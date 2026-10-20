# Vigía integration guide

Hub: {{BASE_URL}}

You are a coding agent. Your human asked you to integrate **Vigía** into the project in your working directory. Vigía is a small error hub: the app reports unexpected errors to it, and AI agents (you, later) read them through MCP or REST. Follow this guide end to end. Ask the human for **nothing** except the agent token, and only if you do not have it (step 2).

## 1. Goal and definition of done

You are done when **all** of these are true:

- [ ] A Vigía project exists for this repo, with a service/component catalog that matches the code (step 3).
- [ ] The `local` ingest token is in the local env file, server-only (step 4).
- [ ] The reporter is copied byte-for-byte and a thin project wrapper exists (step 5).
- [ ] Errors are hooked at the natural points for this stack: framework error hook, error screens, server actions / route handlers / jobs, and previously silent `catch {}` blocks (step 6).
- [ ] The app has a `GET /api/health` endpoint (step 7).
- [ ] No personal data or message contents are sent (step 8).
- [ ] `CLAUDE.md` (or `AGENTS.md`) has a `## Vigía` block (step 9).
- [ ] You triggered a **real error through the app's own code**, and `list_events` shows it with the right service and component (step 10).
- [ ] The production commands are prepared and shown to the human, **not run** (step 4).

## 2. What you need

1. **Hub URL**: `{{BASE_URL}}`.
2. **Agent token** (starts with `vga_`, never with `vgi_`). Look for it, in this order: the `vigia` MCP server (if its tools like `list_projects` are available, you are authenticated already), then the `VIGIA_AGENT_TOKEN` environment variable.

If you have neither, ask the human for exactly this and nothing else: *"I need the Vigía agent token (the hub's `AGENT_TOKEN`). You can register the hub with `claude mcp add --transport http vigia {{BASE_URL}}/mcp --header "Authorization: Bearer <AGENT_TOKEN>"` or give me the token."* Then continue alone.

Never write the agent token into the repo. Never put it in the app's env: the app only ever gets a project **ingest** token (`vgi_...`).

Every call below exists as an MCP tool and as REST. With MCP, use the tool. Without it, use REST with `Authorization: Bearer $VIGIA_AGENT_TOKEN` against `{{BASE_URL}}` (full spec: `{{BASE_URL}}/api/v1/openapi.json`). Errors always come back as `{"error":{"code","message","hint"}}`: read the `hint` and fix the request.

## 3. Map the project: the service/component catalog

Read the codebase and decide the catalog. Every event carries a `service` and a `component`, and these names become the shared vocabulary for errors and user feedback, so choose them with care.

- **service** = the layer: `web`, `api`, `bot`, `email`, `cron`, `edge`, `db`...
- **component** = a concrete part inside a service: `home`, `login`, `whatsapp-send`, `brevo-sync`, `import-csv`, `stripe-webhook`. One component per cohesive piece of code you might want to fix on its own.
- Rules for both: lowercase; pattern `^[a-z0-9][a-z0-9._:/-]*$`; at most 80 characters. Anything else is rejected with 422, so sanitize any dynamic value (see the route helper in step 6).
- Each component needs a **one-line description** (what it does, at most 300 characters) and optionally its source `paths` (at most 20).

Check first whether the project already exists: `list_projects` (`GET /api/v1/projects`).

**New project:** `create_project` (`POST /api/v1/projects`).

- `slug`: required, 2-40 characters, `^[a-z0-9][a-z0-9-]{1,39}$` (lowercase letters, digits, dashes), unique, immutable. Use the repo/product name, e.g. `adp`, `turnos-medicos`.
- `name`: required, e.g. `ADP CRM`. Optional: `description`, `url` (production URL), `repo_url`.
- The response contains the first ingest token (`vgi_...`), **shown once**. Keep it for the `local` env (step 4).

```bash
curl -fsS -X POST {{BASE_URL}}/api/v1/projects \
  -H "Authorization: Bearer $VIGIA_AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"slug":"my-app","name":"My App","url":"https://my-app.vercel.app","repo_url":"https://github.com/me/my-app"}'
```

Then register the catalog with `upsert_components` (`PUT /api/v1/projects/{slug}/components`, up to 100 per call; calling it again updates by service+component):

```json
{ "components": [
  { "service": "web", "component": "home", "description": "Public landing page", "paths": ["app/page.tsx"] },
  { "service": "api", "component": "client-error", "description": "Receives errors from browser error screens", "paths": ["app/api/client-error/route.ts"] },
  { "service": "bot", "component": "whatsapp-send", "description": "Sends WhatsApp messages via the Meta Graph API", "paths": ["lib/bot/whatsapp.ts"] }
] }
```

**Re-integration** (the project already exists, e.g. a new machine or a fresh clone): do not create it again. Call `get_project {slug}` to read the existing catalog and tokens, reuse the catalog (add only what is missing with `upsert_components`), and issue a new token with `create_ingest_token {slug, label: "local"}` because token values are never shown again.

## 4. Tokens and environment variables

Two variables, **server-only**:

| Variable | Value |
| --- | --- |
| `VIGIA_URL` | `{{BASE_URL}}` |
| `VIGIA_INGEST_TOKEN` | the project's `vgi_...` ingest token |

Optional: `VIGIA_ENVIRONMENT` (otherwise `VERCEL_ENV`, then `NODE_ENV`) and `VIGIA_RELEASE` (otherwise `VERCEL_GIT_COMMIT_SHA`).

**Never** use a `NEXT_PUBLIC_` (or `VITE_`, `PUBLIC_`, `EXPO_PUBLIC_`) prefix: the token would ship to every browser. Browsers report through a same-origin server route (step 6), never straight to the hub.

**Local (you do this alone).** Put the token you got from `create_project` / `create_ingest_token` in the git-ignored local env file:

- Next.js and most Node apps: `.env.local`.
- Supabase Edge Functions: `supabase/functions/.env` (used by `supabase functions serve --env-file supabase/functions/.env`).

Verify the file is git-ignored before writing (`git check-ignore -v .env.local`); add the pattern to `.gitignore` if not. Also append the two variable **names** (no values) to `.env.example` if the repo has one.

**Production (you prepare, you do not run).** Issue a separate token so it can be revoked on its own: `create_ingest_token {slug, label: "production"}`. Then build the exact commands for the stack you found and **show them to the human**. Run them only after an explicit OK in this session (they change production of a live app), and only if the relevant CLI is logged in; otherwise the human copies them.

```bash
# Vercel
printf '%s' '{{BASE_URL}}' | vercel env add VIGIA_URL production
printf '%s' 'vgi_PRODUCTION_TOKEN' | vercel env add VIGIA_INGEST_TOKEN production

# Supabase Edge Functions (one command sets all three)
supabase secrets set VIGIA_URL={{BASE_URL}} VIGIA_INGEST_TOKEN=vgi_PRODUCTION_TOKEN VIGIA_ENVIRONMENT=production
supabase functions deploy <function-name>   # once per function you touched
```

Replace `vgi_PRODUCTION_TOKEN` with the real token in the commands you show. A redeploy is needed for new Vercel variables to take effect: say so. Remember these commands for your final report.

## 5. Copy the reporter

The reporter is a single zero-dependency file (only `fetch`). It never throws, never blocks longer than its 2 s timeout, redacts emails and long digit runs, and falls back to `console.error` when the hub is unreachable. Copy it **byte-for-byte** (do not edit, reformat or "improve" it; it is versioned so it can be re-fetched):

```bash
mkdir -p lib/vigia && curl -fsSL {{BASE_URL}}/snippets/reporter.ts -o lib/vigia/reporter.ts
```

(Use the destination from the recipe of your stack in step 6.) Its API:

| Export | Use |
| --- | --- |
| `configureVigia({ url, token, environment, release, waitUntil, timeoutMs, log })` | Optional config. Unset fields fall back to `VIGIA_URL`, `VIGIA_INGEST_TOKEN`, `VIGIA_ENVIRONMENT` / `VERCEL_ENV` / `NODE_ENV`, `VIGIA_RELEASE` / `VERCEL_GIT_COMMIT_SHA`. |
| `reportError(error, { service, component, severity?, metadata? }): string` | Reports an error and returns a short `ref` (8 hex chars) you can show to a user. Reporting the same error object twice returns the same `ref`. |
| `reportEvent({ service, component, message, type?, severity?, metadata? }): string` | For things that are not exceptions (e.g. a webhook rejected, a job found nothing). |
| `await flushVigia()` | Resolves when in-flight sends finish (bounded by the timeout). |

`severity` is `info`, `warning`, `error` (default) or `critical`. Use **`critical` only when the product is down for users or an integration credential is dead** (expired token, revoked API key, `401`/`403` from a provider the app depends on). A single failed request is `error`; something degraded but working is `warning`.

Next to the reporter, create one project wrapper that holds the project's conventions: configuration, the expected-vs-unexpected rule, and a helper that always reports with a valid component name. The recipes below show it for each stack.

### The expected-vs-unexpected rule

Only **unexpected** errors are reported. Expected errors are the app working as designed, and reporting them drowns the real ones.

- **Expected, do not report:** validation errors (zod/yup/form validation), permission/auth denials (RLS, `42501`, "not allowed"), business-rule errors the code throws on purpose (a plain `new Error("The slot is already taken")`, domain error classes), duplicate / constraint violations (Postgres `23xxx`), "no row found" from `.single()` (`PGRST116`), and a provider's normal "no" (e.g. "this number has no WhatsApp").
- **Unexpected, report:** native errors (`TypeError`, `RangeError`, `ReferenceError`, `SyntaxError`: always bugs), network failures (`fetch failed`), timeouts and aborts, errors from third-party integrations (Meta, Stripe, Brevo, Supabase Auth being down), infrastructure database errors (connection, timeout, deadlock, syntax, missing column), and anything that is not an `Error` at all.

This is the pattern used by the reference implementation (its `lib/observability/errores.ts`); the wrapper below inlines it so you do not need that repo.

## 6. Hook it in

Pick the recipe(s) that match the stack. Detect it from `package.json` (`next` version), `supabase/functions/`, or a plain Node entry point. A repo can need several (a Next.js app **and** Edge Functions).

Hook the **natural points**, in this order of value:

1. The framework's catch-all error hook (last line of defence).
2. Error screens (browser errors, via a server route).
3. `catch` blocks of server actions, route handlers, webhooks, jobs and integrations that currently log and swallow.
4. Silent `catch {}` blocks: either report (if the failure is unexpected) or leave a comment saying why it is safe to ignore.

Pass a `component` from the catalog on every call. Add a `metadata` object only with technical, non-personal facts (route, status code, provider error code, ids of opaque records).

### 6a. Next.js 15+ (App Router)

`after` from `next/server` keeps the request alive until the send finishes.

**`lib/vigia/reporter.ts`**: the byte-for-byte copy (step 5).

**`lib/vigia/index.ts`**: the project wrapper.

```ts
import "server-only";
import { after } from "next/server";
import { configureVigia, reportError, type VigiaContext } from "./reporter";

configureVigia({
  url: process.env.VIGIA_URL,
  token: process.env.VIGIA_INGEST_TOKEN,
  environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  release: process.env.VERCEL_GIT_COMMIT_SHA,
  waitUntil: after, // outside a request (scripts, tests) it throws; the reporter catches that and flushVigia() covers it
});

export { reportError, reportEvent, flushVigia } from "./reporter";

const NATIVE = ["TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError"];
const INFRA = ["AbortError", "TimeoutError", "AuthRetryableFetchError", "AuthUnknownError"];
// Postgres / PostgREST codes that mean "no" on purpose: permission, business rule, constraints, .single() without a row.
const EXPECTED_PG = new Set(["42501", "P0001", "P0002", "23502", "23503", "23505", "23514", "23P01", "PGRST116"]);

/** True when the error is the app working as designed (validation, permission, business rule). */
export function isExpectedError(e: unknown): boolean {
  if (e && typeof e === "object") {
    const { name, code, expected, details, hint } = e as Record<string, unknown>;
    if (name === "ZodError" || expected === true) return true;
    if (typeof code === "string" && code) return EXPECTED_PG.has(code) || code.startsWith("23");
    // supabase-js wraps network failures in a PostgREST-shaped error with no code: that is infrastructure.
    if (details !== undefined && hint !== undefined) return false;
  }
  if (e instanceof Error) return !NATIVE.includes(e.name) && !INFRA.includes(e.name);
  return false;
}

/** Makes any string a valid component name: lowercase, [a-z0-9._:/-], max 80, starting with a letter or digit. */
export function safeComponent(raw: string): string {
  const s = raw
    .replace(/\[+(?:\.\.\.)?([^\]]+)\]+/g, ":$1") // /leads/[id] -> /leads/:id
    .toLowerCase()
    .replace(/[^a-z0-9._:/-]/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 80);
  return s || "unknown";
}

/** Reports only unexpected errors. Returns the ref, or null when the error was expected. */
export function reportUnexpected(e: unknown, ctx: VigiaContext): string | null {
  return isExpectedError(e) ? null : reportError(e, { ...ctx, component: safeComponent(ctx.component) });
}
```

**`instrumentation.ts`** (project root, or `src/` if the app uses `src/`): `onRequestError` receives every server error no `catch` handled (page render, server actions, route handlers). Report, then **await the flush**, because the runtime may freeze right after this hook returns.

```ts
import type { Instrumentation } from "next";

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  const { reportError, flushVigia, safeComponent } = await import("@/lib/vigia");
  const error = err as Error & { digest?: string };
  reportError(error, {
    service: context.routeType === "route" ? "api" : "web",
    // One catch-all catalog component keeps the catalog small. routePath is the pattern (/leads/[id]),
    // never the real URL: no ids, no query string.
    component: "unhandled",
    metadata: { route: context.routePath, routeType: context.routeType, digest: error.digest, method: request.method },
  });
  await flushVigia();
};
```

Register `web` / `unhandled` and `api` / `unhandled` ("Errors no code caught: render, actions, route handlers") in the catalog. If the project would rather have one component per route, pass `safeComponent(context.routeType + ":" + context.routePath)` as the component instead (it turns `/leads/[id]` into `/leads/:id`).

**Error screens → server route.** Browser code cannot hold the token, so error screens POST to a same-origin route. Create `app/api/client-error/route.ts`:

```ts
import { NextResponse } from "next/server";
import { flushVigia, reportError, safeComponent } from "@/lib/vigia";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Public on purpose (the error can happen on /login, before any session), so it is defended:
// same origin, body <= 4 KB, 20 reports per minute per instance, fixed fields only, no stack, answers { ref }.
const MAX_BYTES = 4096;
const PER_MINUTE = 20;
let windowStart = 0;
let inWindow = 0;

const clip = (v: unknown, max: number): string | undefined => (typeof v === "string" && v ? v.slice(0, max) : undefined);

/** /leads/123 -> /leads/:id, so the component never carries real ids. */
const normalizePath = (p: string | undefined): string =>
  (p ?? "/").split("?")[0]!.replace(/\/(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{16,})(?=\/|$)/gi, "/:id");

export async function POST(req: Request): Promise<Response> {
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  if (!origin || !host || new URL(origin).host !== host) return new NextResponse(null, { status: 403 });

  const now = Date.now();
  if (now - windowStart > 60_000) {
    windowStart = now;
    inWindow = 0;
  }
  if (++inWindow > PER_MINUTE) return new NextResponse(null, { status: 429 });

  const raw = await req.text();
  if (raw.length > MAX_BYTES) return new NextResponse(null, { status: 413 });

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw);
    if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  const ref = reportError(new Error(clip(data.message, 300) ?? "Client error"), {
    service: "web",
    component: safeComponent(`client:${normalizePath(clip(data.path, 200))}`),
    metadata: { digest: clip(data.digest, 64), origin: "client-error" },
  });
  await flushVigia();
  return NextResponse.json({ ref }, { headers: { "Cache-Control": "no-store" } });
}
```

Browser helper, `lib/vigia/report-client.ts` (no secrets, safe in client components):

```ts
/** Sends a browser error to the same-origin route; resolves with the ref to show the user, or null. */
export async function reportClientError(error: Error & { digest?: string }): Promise<string | null> {
  try {
    const res = await fetch("/api/client-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: error.message, digest: error.digest, path: window.location.pathname }),
      keepalive: true,
    });
    if (!res.ok) return null;
    const { ref } = (await res.json()) as { ref?: string };
    return ref ?? null;
  } catch {
    return null;
  }
}
```

Use it in `app/error.tsx` (and any nested `error.tsx`) and `app/global-error.tsx` (which must render its own `<html><body>`). Keep the existing design, only add the effect and show the `ref` so a user can quote it:

```tsx
"use client";
import { useEffect, useState } from "react";
import { reportClientError } from "@/lib/vigia/report-client";

export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const [ref, setRef] = useState<string | null>(null);
  useEffect(() => {
    void reportClientError(error).then(setRef);
  }, [error]);
  // ...keep the project's existing UI; show `ref` ("error code: a1b2c3d4") and the reset button
  return null;
}
```

If the project already has `error.tsx` / `global-error.tsx`, edit them in place instead of replacing them. If it has none, create `app/error.tsx` and `app/global-error.tsx` with a minimal, neutral UI using the project's own styles.

The route reports components named `client:<path>` (for example `client:/leads/:id`). Components do not have to be registered to be accepted, but register `web` / `client-error` ("Errors caught by browser error screens") if you prefer a stable name: then pass `component: "client-error"` and move the path into `metadata.path`.

**Server actions and route handlers.** Wrap the work, report unexpected failures, and return a generic message with the `ref`:

```ts
"use server";
import { reportUnexpected } from "@/lib/vigia";

export async function importLeads(formData: FormData) {
  try {
    // ...the work
  } catch (e) {
    const ref = reportUnexpected(e, { service: "web", component: "import-leads" });
    if (ref === null) throw e; // expected (validation, permission, business rule): the existing handling stays as is
    return { ok: false as const, error: `Something went wrong (code ${ref}).` };
  }
}
```

Adapt it to how the action already reports failures (return value, redirect, throw). Do not change user-visible behavior for expected errors. Same shape in `app/api/**/route.ts` handlers: `catch (e) { reportUnexpected(e, { service: "api", component: "..." }); return NextResponse.json({ error: "internal" }, { status: 500 }); }`.

**Integrations, webhooks, jobs, silent `catch {}`:** same `reportUnexpected` call with the matching component (`bot` / `whatsapp-send`, `cron` / `brevo-sync`). For a provider credential failure use `severity: "critical"`.

### 6b. Next.js 14 (no `after`, no `onRequestError`)

`onRequestError` and `after` do not exist before Next.js 15. Server component render errors reach `error.tsx` with their message hidden in production, so rely on explicit `catch` blocks plus the error screens. Use the same files as 6a, with two changes.

`lib/vigia/index.ts`: replace the `after` import. If `@vercel/functions` is installed (or the human is fine adding it: `npm i @vercel/functions`), use `waitUntil`; otherwise omit `waitUntil` and flush in the `catch` blocks.

```ts
import "server-only";
import { waitUntil } from "@vercel/functions"; // delete this line and the waitUntil option if the package is not installed
import { configureVigia } from "./reporter";

configureVigia({
  url: process.env.VIGIA_URL,
  token: process.env.VIGIA_INGEST_TOKEN,
  environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  release: process.env.VERCEL_GIT_COMMIT_SHA,
  waitUntil, // omit without @vercel/functions
});
// ...then the same exports and helpers as 6a (isExpectedError, safeComponent, reportUnexpected)
```

Without `waitUntil`, `await flushVigia()` in each `catch` after `reportUnexpected(...)` (the send is bounded by the 2 s timeout, so it cannot hang the request). Do the same in `app/api/client-error/route.ts` (it already awaits). Do not create `instrumentation.ts` for `onRequestError`.

### 6c. Supabase Edge Functions (Deno)

Files: `supabase/functions/_shared/reporter.ts` (byte-for-byte copy: `curl -fsSL {{BASE_URL}}/snippets/reporter.ts -o supabase/functions/_shared/reporter.ts`) and `supabase/functions/_shared/vigia.ts`. The reporter reads `VIGIA_URL`, `VIGIA_INGEST_TOKEN` and `VIGIA_ENVIRONMENT` through `Deno.env.get` by itself.

```ts
// supabase/functions/_shared/vigia.ts
import { configureVigia, flushVigia, reportError, type VigiaContext } from "./reporter.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

configureVigia({
  // EdgeRuntime exists on Supabase's hosted runtime, not in `supabase functions serve` or tests.
  waitUntil: (p) => {
    if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(p);
  },
});

export { flushVigia, reportEvent } from "./reporter.ts";

const NATIVE = ["TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError"];
const INFRA = ["AbortError", "TimeoutError"];

export function isExpectedError(e: unknown): boolean {
  if (e && typeof e === "object") {
    const { name, code, expected } = e as Record<string, unknown>;
    if (name === "ZodError" || expected === true) return true;
    if (typeof code === "string" && code) return code.startsWith("23") || ["42501", "P0001", "P0002", "PGRST116"].includes(code);
  }
  if (e instanceof Error) return !NATIVE.includes(e.name) && !INFRA.includes(e.name);
  return false;
}

export function reportUnexpected(e: unknown, ctx: VigiaContext): string | null {
  return isExpectedError(e) ? null : reportError(e, ctx);
}

/** Wraps a Deno.serve handler: unexpected throws are reported, flushed and answered with a 500 carrying the ref. */
export function withVigia(component: string, handler: (req: Request) => Response | Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    try {
      return await handler(req);
    } catch (e) {
      const ref = reportUnexpected(e, { service: "edge", component });
      await flushVigia(); // bounded by the 2 s timeout; also covers runtimes without EdgeRuntime
      if (ref === null) throw e;
      return new Response(JSON.stringify({ error: "internal", ref }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
  };
}
```

Use it in every function entry point:

```ts
import { withVigia } from "../_shared/vigia.ts";

Deno.serve(withVigia("send-reminders", async (req) => {
  // ...existing handler
  return new Response("ok");
}));
```

Use `service: "edge"` and one component per function (`send-reminders`, `stripe-webhook`), or the catalog's service names if the project already distinguishes them. Also report from inner `catch` blocks with `reportUnexpected(e, { service: "edge", component: "..." })`. Use `Deno.env.get` for any other variable. Secrets are set per environment (step 4); locally they come from `supabase/functions/.env`.

### 6d. Generic Node (scripts, workers, bots, Express/Fastify)

Copy the reporter to `src/vigia/reporter.ts` (or the project's lib folder) and call this once at process start, before anything else:

```ts
import { configureVigia, flushVigia, reportError } from "./vigia/reporter";

configureVigia({ environment: process.env.NODE_ENV }); // url/token come from VIGIA_URL / VIGIA_INGEST_TOKEN

process.on("uncaughtException", async (err) => {
  reportError(err, { service: "api", component: "process", severity: "critical" });
  await flushVigia();
  process.exit(1); // an uncaught exception leaves the process in an unknown state: report, then exit
});

process.on("unhandledRejection", async (reason) => {
  reportError(reason, { service: "api", component: "process" });
  await flushVigia();
});
```

Add the same `reportError` + `reportUnexpected`-style rule (copy `isExpectedError` from 6a without the `server-only` import) to request handlers, job runners and the `catch` blocks of integrations. For long-running jobs, `await flushVigia()` before the process exits. Load `.env` the way the project already does (`dotenv`, `--env-file`).

## 7. Health endpoint

If the app has no health endpoint, add `GET /api/health` (any framework). Contract:

- `200` when `status` is `ok` or `degraded`, `503` when `down`.
- Body: `{ "status": "ok" | "degraded" | "down", "checked_at": "<ISO timestamp>", "version": "<release sha or app version>", "checks": { "<name>": { "status": "ok" | "degraded" | "down", "detail": "<short, no personal data>" } } }`.
- `status` is the worst of the `checks`. Each check must be cheap and time-boxed (about 2 s): a trivial database query, a provider ping only if it is free to call. Never a heavy query.
- No auth, no secrets, no personal data in the body. Send `Cache-Control: no-store`.

Next.js example:

```ts
// app/api/health/route.ts
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  const checks: Record<string, { status: "ok" | "degraded" | "down"; detail?: string }> = {};
  try {
    // replace with the project's cheapest database call
    checks.db = { status: "ok" };
  } catch {
    checks.db = { status: "down", detail: "query failed" };
  }
  const rank = { ok: 0, degraded: 1, down: 2 } as const;
  const status = Object.values(checks).reduce<"ok" | "degraded" | "down">((w, c) => (rank[c.status] > rank[w] ? c.status : w), "ok");
  return NextResponse.json(
    { status, checked_at: new Date().toISOString(), version: process.env.VERCEL_GIT_COMMIT_SHA ?? "dev", checks },
    { status: status === "down" ? 503 : 200, headers: { "Cache-Control": "no-store" } },
  );
}
```

If the project uses `pg_cron`, do not add `pg_net` pings: expose the jobs' last-run status inside this endpoint instead (a SQL function returning each job's last run, evaluated as a `cron` check: `degraded` when a job is overdue, `down` when it keeps failing).

Monitor registration (the hub polling this endpoint, provider status pages, job heartbeats) arrives in a later hub version. Check `{{BASE_URL}}/llms.txt` for monitor endpoints; if they are listed, register an HTTP check on `/api/health`; if not, skip it. Do not invent endpoints.

## 8. Privacy

Events must carry **no personal data and no message contents**. Concretely:

- Never put user names, emails, phone numbers, ID numbers, addresses, chat/email/message bodies, form contents, tokens or cookies in `message` or `metadata`. Report that a WhatsApp send failed with provider code `190`, not what the message said or who it was for.
- Keep `metadata` flat and small (at most 4 KB), with technical facts: route pattern, status code, provider error code, opaque ids.
- Do not interpolate user input into the error messages you throw (a template string embedding the raw input). Describe the failure, not the data.
- Do not send stacks from the browser (the client-error route above sends none).

What is redacted automatically, as a safety net and not as permission: the reporter masks emails (`[email]`) and runs of 7+ digits (`[num]`), replaces values of sensitive metadata keys (anything like `password`, `secret`, `token`, `api_key`, `authorization`, `cookie`, `email`, `phone`, `dni`, `to`, `from`, `body`, `text`, `content`) with `[redacted]`, clips values to 300 characters, and the hub applies the same masking again on arrival. Identifier-like keys (`...Id`, `ref`, `sha`, `digest`, `release`, `version`) keep their digits.

## 9. Leave a `## Vigía` block in the project's CLAUDE.md / AGENTS.md

Future sessions must know how this project reports errors without re-reading this guide. Append to `CLAUDE.md` (and `AGENTS.md` if the repo has one; create `CLAUDE.md` if neither exists) a block like this, with the real values:

````markdown
## Vigía

Error hub for this project: {{BASE_URL}} (guide: {{BASE_URL}}/integrate.md).

- Project slug: `<slug>`
- Env (server-only, never `NEXT_PUBLIC_`): `VIGIA_URL`, `VIGIA_INGEST_TOKEN` (optional `VIGIA_ENVIRONMENT`, `VIGIA_RELEASE`). Local values live in `.env.local`; production values are set in Vercel / Supabase secrets.
- Reporter: `lib/vigia/reporter.ts` is an unmodified copy of {{BASE_URL}}/snippets/reporter.ts (re-fetch it, do not edit it). Project helpers: `lib/vigia/index.ts`.
- Report from new code with `reportUnexpected(error, { service, component })` in `catch` blocks. Expected errors (validation, permissions, business rules) are not reported; unexpected ones (native errors, network, timeouts, integrations, infrastructure DB errors) are. `severity: "critical"` only when the product is down for users or an integration credential is dead.
- No personal data or message contents in `message` or `metadata`.
- Read errors with the `vigia` MCP server (`list_event_groups`, `list_events`, `get_event`) or the REST API.

Service / component catalog (these names are the shared convention with the feedback tool, keep them stable):

| service | component | what it is | paths |
| --- | --- | --- | --- |
| web | home | Public landing page | app/page.tsx |
| api | client-error | Receives errors from browser error screens | app/api/client-error/route.ts |
````

## 10. Verify through the app's own reporter, then report

`send_test_event` (`POST /api/v1/projects/{slug}/test-event`) only proves the hub is reachable and storing events; it does **not** prove the app's reporter works. Verify with the app itself:

1. Start the app in dev with the local env loaded (`npm run dev`, or `supabase functions serve --env-file supabase/functions/.env`).
2. Trigger a **real error through app code**. For Next.js with the route from step 6:
   ```bash
   curl -fsS -X POST localhost:3000/api/client-error -H 'content-type: application/json' -H 'origin: http://localhost:3000' -d '{"message":"vigia smoke test","path":"/"}'
   ```
   It answers `{"ref":"…"}`. For Edge Functions or Node, call an endpoint that throws, or add a temporary dev-only path that calls `reportError(new Error("vigia smoke test"), { service, component })`, then remove it.
3. Read it back: `list_events {project: "<slug>", since: "10m"}` (REST: `GET {{BASE_URL}}/api/v1/events?project=<slug>&since=10m`). Confirm your event is there with the **expected `service` and `component`**, your `ref`, and `environment` `development`.
   - `since` accepts `30m`, `24h`, `7d` or an ISO timestamp. `list_events` is exact; `list_event_groups` counts per hour (window edges round to whole hours), so use `list_events` to verify a fresh event.
   - Nothing shows up? Check the app's console for `[vigia]` lines (`hub responded 401` = wrong token or the agent token was used; `send failed` = wrong `VIGIA_URL` or network), then that the env file was loaded (restart the dev server after editing it).
4. Optionally run `send_test_event {slug}` to confirm the hub path independently.
5. Remove any temporary dev-only code.

**Final report to the human** (short): what you instrumented (files and hooks per stack), the service/component catalog you registered, the verification result (the `ref` and what `list_events` returned), and the **pending production commands** from step 4, ready to copy, waiting for their OK.

## Reference

- API map: `{{BASE_URL}}/llms.txt`; OpenAPI: `{{BASE_URL}}/api/v1/openapi.json`; MCP: `{{BASE_URL}}/mcp`.
- Reading errors later: `list_event_groups {project, since: "24h"}` to triage what fails most (counts are hour-granular), `list_events` with `service`, `component`, `severity`, `ref` or `fingerprint` filters, then `get_event {id}` for the full stack. Page with `next_cursor`.
- Tokens: ingest tokens start with `vgi_` and only work for `POST /api/v1/events`; the agent token must **not** start with `vgi_` and is for everything else. Using the wrong one returns `403 wrong_token_type`.
