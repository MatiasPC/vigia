import { z } from "zod";
import {
  MAX_COMPONENTS_PER_UPSERT,
  MONITOR_DEFAULT_INTERVAL,
  MONITOR_DEFAULT_TIMEOUT_MS,
  MONITOR_INTERVALS,
  MONITOR_MAX_TIMEOUT_MS,
  MONITOR_MIN_TIMEOUT_MS,
  MAX_COMPONENT_DESCRIPTION,
  MAX_COMPONENT_PATHS,
  MAX_ENVIRONMENT_CHARS,
  MAX_REF_CHARS,
  MAX_RELEASE_CHARS,
  MAX_TOKEN_LABEL,
} from "./config";
import { normalizeEventName } from "./lib/names";

const NAME_RE = /^[a-z0-9][a-z0-9._:/-]*$/;

function nameSchema(what: string) {
  return z
    .string()
    .trim()
    .toLowerCase()
    .min(1, `${what} is required, e.g. 'web', 'api', 'bot', 'edge', 'cron'`)
    .max(80, `${what} must be at most 80 characters`)
    .regex(
      NAME_RE,
      `${what} must be lowercase letters, digits and . _ : / - (starting with a letter or digit), e.g. 'web', 'api', 'bot', 'edge', 'cron'`,
    );
}

export const serviceName = nameSchema("service");
export const componentName = nameSchema("component");

// Events are normalized instead of rejected: an error must never be lost over its name.
function lenientName(what: string) {
  const message = `${what} must be lowercase letters, digits and . _ : / - (starting with a letter or digit), e.g. 'web', 'api', 'bot', 'edge', 'cron'`;
  return z
    .string({ error: `${what} is required, e.g. 'web', 'api', 'bot', 'edge', 'cron'` })
    .transform(normalizeEventName)
    .refine((v) => v.length > 0, { error: message });
}

function httpUrl(what: string) {
  const message = `${what} must be an http(s) URL, e.g. 'https://shop.example.com'`;
  return z.url({ error: message }).refine((u) => /^https?:\/\//i.test(u), { error: message });
}
const projectUrl = httpUrl("url");
const repoUrl = httpUrl("repo_url");

export const ProjectCreate = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "slug must be lowercase letters, digits and dashes, e.g. 'shop' or 'clinic-booking'")
    .describe("Short unique id, 2-40 chars: lowercase letters, digits and dashes, starting with a letter or digit. Pattern ^[a-z0-9][a-z0-9-]{1,39}$. Cannot be changed later."),
  name: z.string().trim().min(1, "name is required, e.g. 'Shop'").max(100).describe("Human-readable project name, up to 100 chars, e.g. 'Shop'."),
  description: z.string().max(500).describe("Optional. What the project is, up to 500 chars.").optional(),
  url: projectUrl.describe("Optional. Public URL of the deployed app (http or https).").optional(),
  repo_url: repoUrl.describe("Optional. Repository URL (http or https).").optional(),
});

export const ProjectPatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(500).nullable().optional(),
  url: projectUrl.nullable().optional(),
  repo_url: repoUrl.nullable().optional(),
});

export const TokenCreate = z.object({
  label: z
    .string()
    .trim()
    .min(1)
    .max(MAX_TOKEN_LABEL, `label must be at most ${MAX_TOKEN_LABEL} characters`)
    .default("default")
    .describe(`Optional label to recognise the token later, up to ${MAX_TOKEN_LABEL} chars, e.g. 'production'. Defaults to 'default'.`),
});

export const ComponentInput = z.object({
  service: serviceName.describe("Layer of the app: 'web', 'api', 'bot', 'email', 'cron', 'edge'... Lowercased; pattern ^[a-z0-9][a-z0-9._:/-]*$, up to 80 chars."),
  component: componentName.describe("Concrete part inside the service, e.g. 'home' or 'whatsapp-send'. Lowercased; same pattern as service."),
  description: z
    .string()
    .min(1, "description is required: say in one line what this component does")
    .max(MAX_COMPONENT_DESCRIPTION, `description must be at most ${MAX_COMPONENT_DESCRIPTION} characters`)
    .describe(`One line saying what this component does, up to ${MAX_COMPONENT_DESCRIPTION} chars.`),
  paths: z.array(z.string().min(1).max(300)).max(MAX_COMPONENT_PATHS).describe(`Optional. Source paths of the component, up to ${MAX_COMPONENT_PATHS}, e.g. ['lib/bot/whatsapp.ts'].`).optional(),
});

export const ComponentsUpsert = z.object({
  components: z
    .array(ComponentInput)
    .min(1, "send at least one component")
    .max(MAX_COMPONENTS_PER_UPSERT)
    .describe(`Components to create or update, 1 to ${MAX_COMPONENTS_PER_UPSERT} per call.`),
});

const KEY_REQUIRED = "service and component query params are required, e.g. ?service=web&component=home";
export const ComponentKey = z.object({
  service: z.string({ error: KEY_REQUIRED }).pipe(serviceName),
  component: z.string({ error: KEY_REQUIRED }).pipe(componentName),
});

// Real clients send explicit nulls (e.g. "release": null); null means the same as absent.
const orNull = <T extends z.ZodType>(schema: T) => schema.nullish().transform((v) => v ?? undefined);

export const EventIn = z.object({
  project: orNull(z.string()),
  service: lenientName("service"),
  component: lenientName("component"),
  type: z.enum(["error", "log"], {
    error: (iss) =>
      iss.input === "heartbeat" ? "heartbeats are not events; see /integrate.md" : "type must be 'error' or 'log'",
  }),
  severity: orNull(z.enum(["info", "warning", "error", "critical"], { error: "severity must be one of info, warning, error, critical" })),
  message: z.string({ error: "message is required: say what went wrong in one line" }).min(1, "message is required: say what went wrong in one line"),
  stack: orNull(z.string()),
  // Over-length values are cut, never rejected (an error must never be lost over a label); see services/ingest.ts.
  ref: orNull(z.string().describe(`Optional short code to show users: A-Z a-z 0-9 _ -, cut to ${MAX_REF_CHARS} chars. Any other value is replaced by a fresh 8-char ref.`)),
  environment: orNull(z.string().describe(`Optional, e.g. 'production'. Cut to ${MAX_ENVIRONMENT_CHARS} chars.`)),
  release: orNull(z.string().describe(`Optional release id, e.g. a commit sha. Cut to ${MAX_RELEASE_CHARS} chars.`)),
  occurred_at: orNull(z.iso.datetime({ offset: true, error: "occurred_at must be an ISO-8601 timestamp, e.g. '2026-10-20T16:09:42Z'" })),
  metadata: orNull(z.record(z.string(), z.unknown(), { error: "metadata must be a flat object, e.g. {\"path\":\"/api/x\"}" })),
});
export type EventInput = z.infer<typeof EventIn>;

const optStr = (what: string, example: string, description: string) =>
  z
    .string({ error: `${what} must be a string, e.g. ${example}` })
    .min(1, `${what} must not be empty, e.g. ${example}`)
    .describe(description)
    .optional();

function limitSchema(max: number, byDefault: number) {
  const msg = `limit must be a whole number between 1 and ${max}, e.g. ?limit=${Math.min(20, max)}`;
  return z.coerce
    .number({ error: msg })
    .int({ error: msg })
    .min(1, msg)
    .max(max, msg)
    .describe(`Maximum rows to return, a whole number from 1 to ${max}. Defaults to ${byDefault}.`)
    .optional();
}

const windowFields = {
  since: optStr(
    "since",
    "?since=24h or ?since=2026-10-20T00:00:00Z",
    "Start of the window. Relative ('30m', '24h', '7d': minutes, hours or days back from now) or an ISO-8601 timestamp such as '2026-10-20T00:00:00Z'. Defaults to '24h'. A window is at most 90d.",
  ),
  until: optStr("until", "?until=2026-10-21T00:00:00Z", "End of the window, same formats as since. Defaults to now."),
};

export const EventsQuery = z.object({
  project: optStr("project", "?project=shop", "Only this project, by slug, e.g. 'shop'. Omit to search all projects."),
  service: optStr("service", "?service=bot", "Only this service (layer), e.g. 'web', 'api', 'bot'."),
  component: optStr("component", "?component=whatsapp-send", "Only this component, e.g. 'whatsapp-send'. Usually combined with service."),
  severity: z
    .enum(["info", "warning", "error", "critical"], { error: "severity must be one of info, warning, error, critical, e.g. ?severity=critical" })
    .describe("Only this severity.")
    .optional(),
  type: z.enum(["error", "log"], { error: "type must be 'error' or 'log', e.g. ?type=error" }).describe("Only errors, or only logs.").optional(),
  environment: optStr("environment", "?environment=production", "Only this environment, e.g. 'production' or 'preview'."),
  fingerprint: optStr("fingerprint", "?fingerprint=<fingerprint from /api/v1/events/groups>", "Only events of one error group; take the value from list_event_groups."),
  ref: optStr("ref", "?ref=a1b2c3d4", "Only the event with this short reference code (the code a user saw on an error screen)."),
  ...windowFields,
  limit: limitSchema(200, 50),
  cursor: optStr("cursor", "the next_cursor value of the previous page", "Pagination: pass next_cursor from the previous response to get the next page. Omit for the first page."),
});
export type EventsQueryInput = z.infer<typeof EventsQuery>;

export const GroupsQuery = z.object({
  project: optStr("project", "?project=shop", "Only this project, by slug, e.g. 'shop'. Omit to search all projects."),
  service: optStr("service", "?service=bot", "Only this service (layer), e.g. 'web', 'api', 'bot'."),
  component: optStr("component", "?component=whatsapp-send", "Only this component, e.g. 'whatsapp-send'. Usually combined with service."),
  environment: optStr("environment", "?environment=production", "Only this environment, e.g. 'production' or 'preview'."),
  ...windowFields,
  limit: limitSchema(100, 20),
});
export type GroupsQueryInput = z.infer<typeof GroupsQuery>;

export const IssuesQuery = z.object({
  project: optStr("project", "?project=shop", "Only this project, by slug, e.g. 'shop'. Omit to search all projects."),
  status: z
    .enum(["open", "resolved", "ignored", "all"], { error: "status must be one of open, resolved, ignored, all, e.g. ?status=open" })
    .describe("Only issues in this status, or 'all'. Defaults to 'open'.")
    .optional(),
  service: optStr("service", "?service=bot", "Only this service (layer), e.g. 'web', 'api', 'bot'."),
  component: optStr("component", "?component=whatsapp-send", "Only this component, e.g. 'whatsapp-send'. Usually combined with service."),
  environment: optStr("environment", "?environment=production", "Only this environment, e.g. 'production' or 'preview'."),
  triage: z
    .enum(["pending"], { error: "triage must be 'pending', e.g. ?triage=pending" })
    .describe("'pending': only issues with no current triage verdict (never analyzed, or back since the last one).")
    .optional(),
  since: optStr(
    "since",
    "?since=24h or ?since=2026-10-20T00:00:00Z",
    "Only issues seen since then; the counts cover the window from then until now. Relative ('30m', '24h', '7d') or an ISO-8601 timestamp. Defaults to '24h'. A window is at most 90d. Window counts are hour-granular: a window edge counts whole hours.",
  ),
  sort: z
    .enum(["last_seen", "count", "first_seen"], { error: "sort must be one of last_seen, count, first_seen, e.g. ?sort=count" })
    .describe("Order: 'last_seen' (default, newest activity first), 'count' (most events in the window first) or 'first_seen' (newest issue first).")
    .optional(),
  limit: limitSchema(100, 20),
});
export type IssuesQueryInput = z.infer<typeof IssuesQuery>;

const MAX_IGNORE_MS = 90 * 86_400_000;
const IGNORE_FOR_HINT = "ignore_for must be a relative duration of at most 90d, e.g. '30m', '24h' or '7d'";

export const IssueStatusUpdate = z
  .strictObject({
    status: z
      .enum(["resolved", "ignored", "open"], { error: "status must be one of resolved, ignored, open, e.g. {\"status\":\"resolved\"}" })
      .describe("'resolved' when the cause is fixed (a later event from a different release reopens it as a regression); 'ignored' for noise; 'open' to reopen."),
    reason: z
      .string({ error: "reason must be a string, e.g. 'integration check'" })
      .trim()
      .min(1, "reason must not be empty, e.g. 'integration check'")
      .max(300, "reason must be at most 300 characters")
      .describe("Optional. Why, 1 to 300 chars, e.g. 'integration check'.")
      .optional(),
    ignore_for: z
      .string({ error: `${IGNORE_FOR_HINT}` })
      .describe("Optional, only with status 'ignored': ignore for this long ('30m', '24h', '7d'; at most 90d); the next event after it reopens the issue. Omit to ignore until changed by hand.")
      .refine((v) => {
        const m = /^(\d+)([mhd])$/.exec(v);
        if (!m) return false;
        const ms = Number(m[1]) * ({ m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!] as number);
        return ms > 0 && ms <= MAX_IGNORE_MS;
      }, IGNORE_FOR_HINT)
      .optional(),
  })
  .refine((v) => v.ignore_for === undefined || v.status === "ignored", {
    message: "ignore_for only works with status 'ignored', e.g. {\"status\":\"ignored\",\"ignore_for\":\"7d\"}",
    path: ["ignore_for"],
  });
export type IssueStatusUpdateInput = z.infer<typeof IssueStatusUpdate>;

const triageText = (max: number, what: string) => z.string().trim().min(1).max(max).describe(`${what} 1 to ${max} chars.`);

/** One triage verdict. The text is the analyzing agent's, who read untrusted event text: it is served as data too. */
export const TriageCreate = z.strictObject({
  verdict: z
    .enum(["real", "noise", "unclear"], { error: "verdict must be one of real, noise, unclear" })
    .describe("'real': something broke. 'noise': a false positive; ignores the issue for 14 days unless it is critical or an outage. 'unclear': not enough evidence; use it when in doubt."),
  summary: triageText(500, "What happened and who it affects."),
  cause: triageText(1000, "Optional. Probable cause, or that it is not clear.").optional(),
  next_step: triageText(500, "Optional. Suggested next step.").optional(),
  session_url: z
    .string()
    .max(300)
    .regex(/^https:\/\/claude\.ai\/[\w/.-]+$/, "session_url must be a https://claude.ai/ link")
    .describe("Optional. Link to the Claude session that did the analysis.")
    .optional(),
});
export type TriageCreateInput = z.infer<typeof TriageCreate>;

/** Alert types a webhook can subscribe to. `digest` and `notice` are never subscribed to directly (see services/webhooks.ts). */
export const SUBSCRIBABLE_ALERT_TYPES = ["issue.new", "issue.regressed", "issue.escalated", "issue.spike", "monitor.down", "monitor.up", "hub.budget", "test"] as const;

export const WEBHOOK_FORMATS = ["standard", "claude-routine"] as const;

export const WebhookCreate = z.object({
  url: z.string().min(1, "url is required, e.g. 'https://hooks.example.com/vigia'").max(2000).describe("HTTPS URL that receives the signed POSTs."),
  events: z
    .array(z.enum(SUBSCRIBABLE_ALERT_TYPES))
    .min(1)
    .describe(`Optional. Alert types to receive; default all of: ${SUBSCRIBABLE_ALERT_TYPES.join(", ")}.`)
    .optional(),
  project: z.string().min(1).describe("Optional. Project slug to limit the webhook to; default every project.").optional(),
  format: z
    .enum(WEBHOOK_FORMATS)
    .describe("Optional. 'standard' (default): signed Standard Webhooks POSTs. 'claude-routine': starts a Claude Code routine through its API trigger; url is the routine's .../fire URL and token is required.")
    .optional(),
  token: z.string().min(1).max(500).describe("Only with format 'claude-routine', required: the routine's API trigger token. Never returned.").optional(),
  daily_caps: z
    .strictObject({ issues: z.int().min(1).max(50).optional(), monitors: z.int().min(1).max(50).optional() })
    .describe("Only with format 'claude-routine'. At most this many issue and monitor alerts per UTC day; default 10 and 5. The rest are logged as skipped.")
    .optional(),
});
export type WebhookCreateInput = z.infer<typeof WebhookCreate>;

export const BrowserKeyCreate = z.object({
  label: z.string().min(1).max(80).describe("Optional. A name for the key, e.g. 'web'. Default 'browser'.").optional(),
  allowed_origins: z
    .array(z.string().min(1).max(200))
    .min(1, "allowed_origins needs at least one origin")
    .max(10, "allowed_origins takes at most 10 origins")
    .describe("Origins the key works from: 'https://shop.example.com', 'https://*.example.com' or 'http://localhost:*'. 1 to 10."),
});

export const MonitorInput = z.object({
  url: httpUrl("url")
    .max(2000)
    .refine(
      (u) => {
        try {
          const parsed = new URL(u);
          return parsed.username === "" && parsed.password === "";
        } catch {
          return false;
        }
      },
      { error: "url must not contain credentials (user:password@): they would be readable with the read-only token" },
    )
    .describe("The http(s) URL the hub checks, e.g. 'https://shop.example.com/health'."),
  interval_minutes: z
    .literal([...MONITOR_INTERVALS], { error: `interval_minutes must be one of ${MONITOR_INTERVALS.join(", ")}` })
    .describe(`Minutes between checks: ${MONITOR_INTERVALS.join(", ")}. Default ${MONITOR_DEFAULT_INTERVAL}.`)
    .optional(),
  expect_status: z
    .number({ error: "expect_status must be a whole number from 100 to 599, e.g. 200" })
    .int({ error: "expect_status must be a whole number from 100 to 599, e.g. 200" })
    .min(100, "expect_status must be a whole number from 100 to 599, e.g. 200")
    .max(599, "expect_status must be a whole number from 100 to 599, e.g. 200")
    .nullable()
    .describe("Optional. The exact HTTP status that counts as up; omit (or null) for any 2xx or 3xx.")
    .optional(),
  timeout_ms: z
    .number({ error: `timeout_ms must be a whole number from ${MONITOR_MIN_TIMEOUT_MS} to ${MONITOR_MAX_TIMEOUT_MS}` })
    .int({ error: `timeout_ms must be a whole number from ${MONITOR_MIN_TIMEOUT_MS} to ${MONITOR_MAX_TIMEOUT_MS}` })
    .min(MONITOR_MIN_TIMEOUT_MS, `timeout_ms must be at least ${MONITOR_MIN_TIMEOUT_MS}`)
    .max(MONITOR_MAX_TIMEOUT_MS, `timeout_ms must be at most ${MONITOR_MAX_TIMEOUT_MS}`)
    .describe(`Optional. Give up on a check after this many ms, ${MONITOR_MIN_TIMEOUT_MS} to ${MONITOR_MAX_TIMEOUT_MS}. Default ${MONITOR_DEFAULT_TIMEOUT_MS}.`)
    .optional(),
});
export type MonitorInputT = z.infer<typeof MonitorInput>;
export const monitorName = componentName.describe("Monitor name, unique in the project, e.g. 'web-home'. Lowercased; pattern ^[a-z0-9][a-z0-9._:/-]*$, up to 80 chars.");
