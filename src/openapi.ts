import { z } from "zod";
import { DAILY_EVENT_BUDGET, MAX_STORED_PER_FINGERPRINT_HOUR, RATE_LIMIT_PER_MINUTE } from "./config";
import {
  ComponentKey,
  ComponentsUpsert,
  EventIn,
  EventsQuery,
  GroupsQuery,
  IssueStatusUpdate,
  IssuesQuery,
  ProjectCreate,
  ProjectPatch,
  MonitorInput,
  TokenCreate,
  BrowserKeyCreate,
  TriageCreate,
  WebhookCreate,
} from "./schemas";
import { VERSION } from "./version";

type Json = Record<string, unknown>;

/** Request-side JSON Schema straight from the zod schema, so the spec cannot drift from validation. */
const bodySchema = (schema: z.ZodType): Json => {
  const { $schema: _omit, ...rest } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Json;
  return rest;
};

const body = (schema: z.ZodType, required = true): Json => ({
  required,
  content: { "application/json": { schema: bodySchema(schema) } },
});

/** Query parameters generated from an object schema (descriptions come from the zod `.describe()` calls). */
function queryParams(schema: z.ZodType, required: string[] = []): Json[] {
  const js = bodySchema(schema) as { properties?: Record<string, Json> };
  return Object.entries(js.properties ?? {}).map(([name, s]) => {
    const { description, ...rest } = s as { description?: string };
    return { name, in: "query", required: required.includes(name), ...(description ? { description } : {}), schema: rest };
  });
}

const slugParam: Json = {
  name: "slug",
  in: "path",
  required: true,
  description: "Project slug, e.g. 'shop'.",
  schema: { type: "string" },
};

const errorResponse = (description: string): Json => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});

const ok = (description: string, example?: unknown): Json => ({
  description,
  content: { "application/json": { schema: { type: "object" }, ...(example === undefined ? {} : { example }) } },
});

const agent = [{ bearerAuth: [] }];
const COMMON_ERRORS = {
  "401": errorResponse("Missing or invalid token."),
  "403": errorResponse("wrong_token_type (agent token vs vgi_ ingest token), or read_only_token (the vgr_ read token on a write)."),
};
const VALIDATION = { "422": errorResponse("Invalid field; the message says what to send instead.") };
const RETRY_AFTER = { "Retry-After": { description: "Seconds to wait before sending again.", schema: { type: "integer" } } };
const LIMITS =
  `rate_limited: over ${RATE_LIMIT_PER_MINUTE} events/minute for this project. ` +
  `hub_budget_exceeded: the hub's shared daily budget (HUB_DAILY_EVENTS, default 4500) is spent; every project is refused until 00:00 UTC. ` +
  `daily_budget_exceeded: over ${DAILY_EVENT_BUDGET} events this UTC day; refused until 00:00 UTC. Refused events are not stored or counted.`;
const PAUSE_HEADER = { "x-vigia-pause": { description: "Seconds the client must stay quiet (3600 by default, or Retry-After when larger).", schema: { type: "integer" } } };
const ADMIN_ONLY = { "403": errorResponse("wrong_token_type, or read_only_token: this route is admin-only and the read token (vgr_...) is refused.") };
const webhookIdParam: Json = { name: "id", in: "path", required: true, description: "Webhook id from list_webhooks, e.g. 'whk_...'.", schema: { type: "string" } };
const monitorNameParam: Json = { name: "name", in: "path", required: true, description: "Monitor name, unique in the project, e.g. 'web-home'.", schema: { type: "string" } };
const NOT_FOUND = { "404": errorResponse("Unknown project, event or component.") };

export function buildOpenApi(baseUrl: string): Json {
  return {
    openapi: "3.1.0",
    info: {
      title: "Vigía",
      version: VERSION,
      description:
        "Error ingestion and query API for AI agents. Apps send events with a per-project ingest token (vgi_...); agents read and manage everything with the agent token (must NOT start with vgi_). Integration guide: /integrate.md. Errors always look like {error:{code,message,hint?,field?}}.",
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "Agent token for /api/v1/projects/*, GET /api/v1/events*, and /mcp: AGENT_TOKEN (vga_...; full access) or the optional read-only AGENT_READ_TOKEN (vgr_...; GET routes and the read MCP tools only, 403 read_only_token on writes). The optional AGENT_TRIAGE_TOKEN (vgt_...) adds one write: POST /api/v1/issues/{id}/triage.",
        },
        ingestAuth: {
          type: "http",
          scheme: "bearer",
          description: "A project's ingest token (vgi_...), only for POST /api/v1/events. The agent token is rejected there with 403 wrong_token_type.",
        },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: { code: { type: "string" }, message: { type: "string" }, hint: { type: "string" }, field: { type: "string" } },
            },
          },
        },
      },
    },
    paths: {
      "/": {
        get: { summary: "Plain-text pointer to the docs (public).", security: [], responses: { "200": { description: "text/plain" } } },
      },
      "/integrate.md": {
        get: {
          summary: "The integration guide for coding agents, with this hub's URL filled in (public). Same text as the get_integration_guide MCP tool.",
          security: [],
          responses: { "200": { description: "text/markdown" } },
        },
      },
      "/llms.txt": {
        get: { summary: "API map for LLM agents (public).", security: [], responses: { "200": { description: "text/plain" } } },
      },
      "/snippets/reporter.ts": {
        get: {
          summary: "The zero-dependency reporter to copy verbatim into an app (public).",
          security: [],
          responses: { "200": { description: "text/plain (TypeScript)" } },
        },
      },
      "/api/v1/openapi.json": {
        get: { summary: "This document (public).", security: [], responses: { "200": ok("OpenAPI 3.1 document.") } },
      },
      "/health": {
        get: { summary: "Liveness of the hub itself (public).", security: [], responses: { "200": ok("{status:'ok', service, version}") } },
      },
      "/api/v1/projects": {
        post: {
          summary: "Create a project; returns it with its first ingest token (shown once).",
          security: agent,
          requestBody: body(ProjectCreate),
          responses: { "201": ok("Project and ingest token."), ...COMMON_ERRORS, ...VALIDATION, "409": errorResponse("Slug already exists.") },
        },
        get: { summary: "List projects with component counts and last event time.", security: agent, responses: { "200": ok("{projects:[...]}"), ...COMMON_ERRORS } },
      },
      "/api/v1/projects/{slug}": {
        get: {
          summary: "One project with its components and ingest tokens (metadata only).",
          security: agent,
          parameters: [slugParam],
          responses: { "200": ok("Project, components, tokens."), ...COMMON_ERRORS, ...NOT_FOUND },
        },
        patch: {
          summary: "Update name, description, url or repo_url (null clears an optional field).",
          security: agent,
          parameters: [slugParam],
          requestBody: body(ProjectPatch),
          responses: { "200": ok("{project}"), ...COMMON_ERRORS, ...NOT_FOUND, ...VALIDATION },
        },
      },
      "/api/v1/projects/{slug}/tokens": {
        post: {
          summary: "Issue another ingest token (vgi_...), shown once. Body is optional.",
          security: agent,
          parameters: [slugParam],
          requestBody: body(TokenCreate, false),
          responses: { "201": ok("The token, shown once."), ...COMMON_ERRORS, ...NOT_FOUND, ...VALIDATION },
        },
      },
      "/api/v1/projects/{slug}/tokens/{id}": {
        delete: {
          summary: "Revoke an ingest token.",
          security: agent,
          parameters: [slugParam, { name: "id", in: "path", required: true, description: "Token id from get_project.", schema: { type: "string" } }],
          responses: { "200": ok("{revoked:true, id}"), ...COMMON_ERRORS, ...NOT_FOUND },
        },
      },
      "/api/v1/projects/{slug}/components": {
        get: { summary: "List the component catalogue.", security: agent, parameters: [slugParam], responses: { "200": ok("{components:[...]}"), ...COMMON_ERRORS, ...NOT_FOUND } },
        put: {
          summary: "Create or update components (upsert by service+component).",
          security: agent,
          parameters: [slugParam],
          requestBody: body(ComponentsUpsert),
          responses: { "200": ok("{components:[...]}"), ...COMMON_ERRORS, ...NOT_FOUND, ...VALIDATION },
        },
        delete: {
          summary: "Delete one component.",
          security: agent,
          parameters: [slugParam, ...queryParams(ComponentKey, ["service", "component"])],
          responses: { "200": ok("{deleted:true}"), ...COMMON_ERRORS, ...NOT_FOUND, ...VALIDATION },
        },
      },
      "/api/v1/projects/{slug}/test-event": {
        post: {
          summary: "Store a test log event for the project. Proves connectivity only, not the app's reporter.",
          security: agent,
          parameters: [slugParam],
          responses: {
            "201": ok("The stored test event."),
            ...COMMON_ERRORS,
            ...NOT_FOUND,
            "429": errorResponse(
              `test_event_not_stored: more than ${MAX_STORED_PER_FINGERPRINT_HOUR} test events this hour (counted, not stored; retry next hour). Also the project's ingest limits: ${LIMITS}`,
            ),
          },
        },
      },
      "/api/v1/events": {
        post: {
          summary: "Ingest one event or an array of up to 50. Needs a project ingest token (vgi_...), not the agent token.",
          security: [{ ingestAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { oneOf: [bodySchema(EventIn), { type: "array", maxItems: 50, items: bodySchema(EventIn) }] },
                example: { service: "web", component: "home", type: "error", severity: "error", message: "Something failed" },
              },
            },
          },
          responses: {
            "202": ok(
              `{accepted, stored, ids, refs}: one id and ref per event, in order; ids[i] is null for an event that was counted but not stored (past ${MAX_STORED_PER_FINGERPRINT_HOUR} of the same error in an hour).`,
              { accepted: 1, stored: 1, ids: ["evt_..."], refs: ["a1b2c3d4"] },
            ),
            ...COMMON_ERRORS,
            ...VALIDATION,
            "413": errorResponse("Body larger than 256 KB."),
            "429": { ...errorResponse(LIMITS), headers: RETRY_AFTER },
          },
        },
        get: {
          summary: "List events, newest first, with filters and cursor pagination (agent token).",
          security: agent,
          parameters: queryParams(EventsQuery),
          responses: { "200": ok("{events:[...], next_cursor}"), ...COMMON_ERRORS, ...VALIDATION },
        },
      },
      "/api/v1/events/groups": {
        get: {
          summary: "Events grouped by fingerprint with counts and trend. Window counts are hour-granular.",
          security: agent,
          parameters: queryParams(GroupsQuery),
          responses: { "200": ok("{window, total_in_window, groups:[...]}"), ...COMMON_ERRORS, ...VALIDATION },
        },
      },
      "/api/v1/events/{id}": {
        get: {
          summary: "One event in full, including the stack.",
          security: agent,
          parameters: [{ name: "id", in: "path", required: true, description: "Event id from list_events.", schema: { type: "string" } }],
          responses: { "200": ok("The event."), ...COMMON_ERRORS, ...NOT_FOUND },
        },
      },
      "/api/v1/issues": {
        get: {
          summary: "Issues: one per distinct error (fingerprint), with status, severity, window counts, is_new, is_regression and any live claim. Start here to triage.",
          security: agent,
          parameters: queryParams(IssuesQuery),
          responses: { "200": ok("{notice, window, total, truncated, issues:[...]}: notice first, the window used, total matching issues, truncated when more matched than returned, and the issues."), ...COMMON_ERRORS, ...VALIDATION },
        },
      },
      "/api/v1/issues/{id}": {
        get: {
          summary: "One issue with everything needed to work on it: releases, regressions, component catalog entry, latest event (or stored sample), 14-day trend, monitors and next_steps.",
          security: agent,
          parameters: [{ name: "id", in: "path", required: true, description: "Issue id from list_issues.", schema: { type: "string" } }],
          responses: { "200": ok("The issue context pack."), ...COMMON_ERRORS, "404": errorResponse("issue_not_found: no issue with that id.") },
        },
        patch: {
          summary:
            "Change an issue's status: 'resolved' (a later event from a different release reopens it as a regression), 'ignored' (optionally ignore_for, e.g. '7d'; the next event after it reopens the issue) or 'open'. Admin only: the read token (vgr_...) gets 403. Returns the same pack as GET, with the new status.",
          security: agent,
          parameters: [{ name: "id", in: "path", required: true, description: "Issue id from list_issues.", schema: { type: "string" } }],
          requestBody: body(IssueStatusUpdate),
          responses: {
            "200": ok("The issue context pack with the new status."),
            "400": errorResponse("invalid_json: the body is not valid JSON."),
            "401": COMMON_ERRORS["401"],
            "403": ADMIN_ONLY["403"],
            "404": errorResponse("issue_not_found: no issue with that id."),
            ...VALIDATION,
          },
        },
      },
      "/api/v1/issues/{id}/triage": {
        post: {
          summary:
            "Record the verdict of analyzing an issue: 'real', 'noise' or 'unclear'. 'noise' ignores an open issue for 14 days unless it is critical, an outage or one of the hub's own. Triage token (vgt_...) or admin; the read token gets 403. Returns the same pack as GET, with the verdict in triage.",
          security: agent,
          parameters: [{ name: "id", in: "path", required: true, description: "Issue id from list_issues.", schema: { type: "string" } }],
          requestBody: body(TriageCreate),
          responses: {
            "201": ok("The issue context pack with the new verdict first in triage."),
            "400": errorResponse("invalid_json: the body is not valid JSON."),
            "401": COMMON_ERRORS["401"],
            "403": errorResponse("read_only_token: the read token cannot record verdicts."),
            "404": errorResponse("issue_not_found: no issue with that id."),
            ...VALIDATION,
          },
        },
      },
      "/api/v1/projects/{slug}/browser-keys": {
        post: {
          summary: "Create a public browser key (vgb_...) for v.js. Admin only. The key is shown once; it is public by design (it only works from the allowed origins and can only report errors).",
          security: agent,
          parameters: [slugParam],
          requestBody: body(BrowserKeyCreate),
          responses: {
            "201": ok("{id, key, allowed_origins, label}: the key (vgb_...) is shown once.", { id: "bk_...", key: "vgb_...", allowed_origins: ["https://shop.example.com"] }),
            ...COMMON_ERRORS,
            ...ADMIN_ONLY,
            "404": errorResponse("Unknown project."),
            "422": errorResponse("allowed_origins must hold 1 to 10 origins: 'https://host[:port]' (no path, no trailing slash), 'https://*.example.com' (subdomains only, not the bare domain) or exactly 'http://localhost:*'. Any other http:// origin, a path, a query or userinfo is refused."),
          },
        },
        get: { summary: "List a project's browser keys (id, label, allowed origins, revoked_at; never the key). Admin only.", security: agent, parameters: [slugParam], responses: { "200": ok("{browser_keys:[...]}"), ...COMMON_ERRORS, ...ADMIN_ONLY, "404": errorResponse("Unknown project.") } },
      },
      "/api/v1/projects/{slug}/browser-keys/{id}": {
        delete: {
          summary: "Revoke a browser key; it stops being accepted within a minute. Admin only. To answer abuse, revoke and create a new key.",
          security: agent,
          parameters: [slugParam, { name: "id", in: "path", required: true, description: "Browser key id from list_browser_keys, e.g. 'bk_...'.", schema: { type: "string" } }],
          responses: { "200": ok("{revoked:true, id}"), ...COMMON_ERRORS, ...ADMIN_ONLY, "404": errorResponse("browser_key_not_found.") },
        },
      },
      "/api/v1/browser-events": {
        post: {
          summary: "Report one browser error with a public browser key. No bearer token: the key in the body is checked against the request's Origin. Sent by v.js.",
          description:
            "Body: JSON text, sent as text/plain (application/json also works), at most 8 KB. Stored as service 'web', component 'browser', severity error, source browser: it counts against the browser budget (300 a day, 20 a minute per project) and the cap of 30 new issues a day. The stack is rebuilt by the hub from at most 10 frames whose file is on the request's own Origin. Every 403 and 429 carries x-vigia-pause (seconds, default 3600): send nothing for that long. CORS: access-control-allow-origin echoes the Origin only when the key allows it.",
          security: [],
          requestBody: {
            required: true,
            content: {
              "text/plain": {
                schema: { type: "string", description: "JSON text: {key, message, frames?: [{fn, file, line, col}], path?, release?, environment?, kind?: 'error'|'unhandledrejection'}." },
                example: '{"key":"vgb_...","message":"x is undefined","path":"/cart","release":"1.4.2","environment":"production","kind":"error"}',
              },
            },
          },
          responses: {
            "204": { description: "Accepted. No body." },
            "400": errorResponse("invalid_json or invalid_body."),
            "403": { ...errorResponse("browser_key_invalid (unknown or revoked key) or origin_not_allowed (Origin missing or not allowed for the key)."), headers: PAUSE_HEADER },
            "413": errorResponse("payload_too_large: the body exceeds 8192 bytes."),
            "429": { ...errorResponse("Refused by the browser, hub or minute limit (rate_limited, daily_budget_exceeded, hub_budget_exceeded)."), headers: { ...RETRY_AFTER, ...PAUSE_HEADER } },
          },
        },
      },
      "/api/v1/webhooks": {
        post: {
          summary: "Create a webhook that receives signed alert POSTs (Standard Webhooks). New subscriptions include issue.escalated by default. Admin only. The whsec_ secret is returned once. With format claude-routine it starts a Claude Code routine instead, and no secret is returned.",
          security: agent,
          requestBody: body(WebhookCreate),
          responses: {
            "201": ok("{webhook, secret}: the secret (whsec_...) is shown once.", { webhook: { id: "whk_...", url: "https://hooks.example.com/vigia", events: ["issue.new"], project: null }, secret: "whsec_..." }),
            ...COMMON_ERRORS,
            ...ADMIN_ONLY,
            ...VALIDATION,
            "409": errorResponse("webhook_limit: at most 20 active webhooks."),
          },
        },
        get: { summary: "List webhooks (never their secrets) with the latest delivery of each. Admin only.", security: agent, responses: { "200": ok("{webhooks:[...]}"), ...COMMON_ERRORS, ...ADMIN_ONLY } },
      },
      "/api/v1/webhooks/{id}": {
        delete: {
          summary: "Delete a webhook and its delivery log. Admin only.",
          security: agent,
          parameters: [webhookIdParam],
          responses: { "200": ok("{deleted:true, id}"), ...COMMON_ERRORS, ...ADMIN_ONLY, "404": errorResponse("Unknown webhook.") },
        },
      },
      "/api/v1/webhooks/{id}/test": {
        post: {
          summary: "Send a signed test alert (type 'test') to the webhook now. Admin only.",
          security: agent,
          parameters: [webhookIdParam],
          responses: { "200": ok("{status: delivered|failed, http_status}", { status: "delivered", http_status: 200 }), ...COMMON_ERRORS, ...ADMIN_ONLY, "404": errorResponse("Unknown webhook.") },
        },
      },
      "/api/v1/webhooks/{id}/deliveries": {
        get: {
          summary: "Recent deliveries of a webhook (the last 100 are kept). Admin only.",
          security: agent,
          parameters: [webhookIdParam, { name: "limit", in: "query", required: false, description: "Default 20.", schema: { type: "integer" } }],
          responses: { "200": ok("{deliveries:[{id, type, status, http_status, attempts, error, created_at}]}"), ...COMMON_ERRORS, ...ADMIN_ONLY, "404": errorResponse("Unknown webhook.") },
        },
      },
      "/api/v1/projects/{slug}/monitors": {
        get: {
          summary: "List the project's uptime monitors with state (unknown, up, down) and recent incidents. The read token is allowed.",
          security: agent,
          parameters: [slugParam],
          responses: { "200": ok("{notice, monitors:[...]}"), ...COMMON_ERRORS, ...NOT_FOUND },
        },
      },
      "/api/v1/projects/{slug}/monitors/{name}": {
        put: {
          summary: "Create or update a monitor (idempotent by project and name). The hub requests the url on a schedule and alerts when it is down. Admin only.",
          security: agent,
          parameters: [slugParam, monitorNameParam],
          requestBody: body(MonitorInput),
          responses: {
            "200": ok("{monitor, created:false}"),
            "201": ok("{monitor, created:true}"),
            ...COMMON_ERRORS,
            ...ADMIN_ONLY,
            ...NOT_FOUND,
            ...VALIDATION,
            "409": errorResponse("monitor_capacity: some minute would run more than 20 checks (hub-wide, 1200 an hour); or monitor_conflict: a concurrent request created the same monitor, retry."),
          },
        },
        delete: {
          summary: "Delete a monitor. Admin only.",
          security: agent,
          parameters: [slugParam, monitorNameParam],
          responses: { "200": ok("{deleted:true, name}"), ...COMMON_ERRORS, ...ADMIN_ONLY, ...NOT_FOUND },
        },
      },
      "/api/v1/usage": {
        get: {
          summary: "Today's (UTC) usage against the limits: hub events and exceptions, per-project events, browser events and stored bytes, monitor checks, webhook deliveries. The read token is allowed.",
          security: agent,
          responses: { "200": ok("{day, hub, projects, monitors, deliveries_today}"), ...COMMON_ERRORS },
        },
      },
      "/mcp": {
        post: {
          summary: "MCP (Model Context Protocol) endpoint, Streamable HTTP, stateless. Not a REST resource: connect an MCP client with the agent token.",
          description:
            "Tools: get_integration_guide, list_projects, get_project, create_project, create_ingest_token, upsert_components, list_issues, get_issue, update_issue, triage_issue, list_events, get_event, list_event_groups, send_test_event, create_browser_key, list_browser_keys, revoke_browser_key, create_webhook, list_webhooks, delete_webhook, test_webhook, list_monitors, upsert_monitor, delete_monitor, get_usage. A session opened with AGENT_READ_TOKEN lists only list_projects, get_project, list_issues, get_issue, list_events, list_event_groups, get_event, list_monitors, get_usage and get_integration_guide. Register with: claude mcp add --transport http vigia <hub>/mcp --header \"Authorization: Bearer <AGENT_TOKEN>\".",
          security: agent,
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", description: "JSON-RPC 2.0 message." } } } },
          responses: { "200": ok("JSON-RPC response (JSON or SSE)."), ...COMMON_ERRORS },
        },
      },
    },
  };
}
