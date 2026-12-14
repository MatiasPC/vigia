// Tunable limits live here, one constant each. Populated by later tasks.
export const MAX_COMPONENTS_PER_UPSERT = 100;
export const MAX_COMPONENT_PATHS = 20;
export const MAX_COMPONENT_DESCRIPTION = 300;
export const MAX_TOKEN_LABEL = 40;

// Event ingestion limits.
export const MAX_BATCH_EVENTS = 50;
export const MAX_BODY_BYTES = 262144;
export const MAX_MESSAGE_CHARS = 1024;
export const MAX_STACK_CHARS = 16384;
export const MAX_METADATA_BYTES = 4096;
export const MAX_STORED_PER_FINGERPRINT_HOUR = 20;
export const MAX_ENVIRONMENT_CHARS = 32;
export const MAX_RELEASE_CHARS = 64;
export const MAX_REF_CHARS = 64;

// Storm protection, sized to the D1 / Workers free quotas (about 100k rows written and 100k requests a day).
export const RATE_LIMIT_PER_MINUTE = 60; // accepted events per minute per project
export const DAILY_EVENT_BUDGET = 2000; // accepted events per project per UTC day
// Accepted events per UTC day for the whole hub, all projects together (services/hub-budget.ts); the HUB_DAILY_EVENTS
// var overrides it. Sized so a full day of ingest plus the purge fits in 80% of D1 Free's 100000 rows written a day.
// Measured (test/hub-budget.test.ts, meteredDb): an accepted 1-event request on a warm project writes 13 rows when it
// is the first of its minute (it folds the closed minute rows into the day row), 10 otherwise. With 13:
// 5000 x 13 + 20000 (PURGE_MAX_ROWS_WRITTEN_PER_RUN) = 85000 > 80000, so the default is the largest multiple of 500
// that fits: 4500 x 13 + 20000 = 78500 <= 80000. (A request opening a new fingerprint costs more, 15-18 rows; batches
// cost less per event, about 2 rows each for 50 events of one fingerprint.)
export const HUB_DAILY_EVENTS_DEFAULT = 4500;
// New server issues the hub opens per UTC day for requests a project or hub limit refused (services/hub-budget.ts):
// a new problem is never lost, but this exception has its own cap.
export const HUB_EXCEPTIONS_PER_DAY = 200;
export const CLOCK_FUTURE_TOLERANCE_MS = 5 * 60_000;
export const CLOCK_PAST_WINDOW_MS = 7 * 86_400_000;

// Input and CPU bounds per request (security audit A-L2, A-L3, A-L9, A-I1).
// The redactor reads at most this many chars per request, in total: service and component names (during
// validation), then message, environment, release, metadata and stack. Names, messages, environments and releases
// are always read (a full batch of the longest ones is 129600 chars); past the cap, stacks are cut first, then
// metadata. See services/redaction-budget.ts.
export const MAX_REDACT_CHARS_PER_REQUEST = 131072;
// Event service/component names are normalized (and masked) from their first this-many raw chars; the result is
// at most 80 chars. 256 keeps a full batch of the longest names inside the redaction budget.
export const MAX_RAW_NAME_CHARS = 256;
// cutAndRedact(text, max) reads max + this many chars, so an email straddling the cut is masked whole
// (snippets/reporter.ts MAX_EMAIL_CHARS).
export const REDACT_LOOKAHEAD_CHARS = 320;
// Failed authentications per client IP and minute, per isolate, before auth answers 429 without touching D1.
export const FAILED_AUTH_LIMIT_PER_MINUTE = 20;
export const FAILED_AUTH_TRACKED_ADDRESSES = 10_000;
// Caller-supplied values echoed in error messages are clipped to this many chars.
export const MAX_REFLECTED_CHARS = 100;

// Catalog rows that events may create (undocumented, empty description) per project (security audit A-L11). Past it,
// events are still stored and counted, but no catalog row is created for a new service/component pair.
export const AUTO_COMPONENTS_MAX = 200;

// Browser-relayed events (metadata.origin exactly "client-error", set by the apps' public relay routes; security
// audit A-M1): their own limits per project, counted inside the project's (a browser event spends one unit of both),
// so anonymous traffic cannot spend the whole budget of the project's server-side reporting.
export const BROWSER_RATE_LIMIT_PER_MINUTE = 20;
export const BROWSER_DAILY_BUDGET = 300;
// Their message is stored clipped to this many chars, on one line; their stack is dropped (except a browser-key
// event's hub-built stack, below).
export const BROWSER_MAX_MESSAGE_CHARS = 300;
// POST /api/v1/browser-events (public browser keys, routes/browser-events.ts): the body cap, the frames kept, the
// stored path's length, and the default pause (seconds) a 403 or 429 asks the page's v.js to keep.
export const BROWSER_EVENT_MAX_BODY_BYTES = 8192;
export const BROWSER_MAX_FRAMES = 10;
export const BROWSER_MAX_PATH_CHARS = 200;
export const BROWSER_PAUSE_SECONDS = 3600;
// New browser issues a project may open per UTC day; the rest land in one overflow issue (services/issue-cap.ts).
export const BROWSER_NEW_ISSUES_PER_DAY = 30;
// Same for server-reported issues (their own count, independent of the browser one).
export const SERVER_NEW_ISSUES_PER_DAY = 100;
// An issue title is stored cut to this many chars.
export const MAX_ISSUE_TITLE_CHARS = 300;
// The hub's own service name (budget alerts, test events, the browser overflow issue).
export const RESERVED_SERVICE = "vigia";

// Storage bound and retention (security audit A-M2), so one token cannot fill D1 (500 MB on the free plan).
// The purge (services/retention.ts), run by the per-minute Cron Trigger at PURGE_AT_UTC, deletes event rows, counter
// rows and rate-limit rows older than these many days.
export const EVENT_RETENTION_DAYS = 14;
export const COUNTER_RETENTION_DAYS = 90;
export const RATE_LIMIT_RETENTION_DAYS = 2;
// Once a project's stored event rows reach this many bytes in a UTC day, further events are counted, not stored.
export const STORED_BYTES_PER_PROJECT_PER_DAY = 4194304;
// The purge deletes at most PURGE_CHUNK_ROWS rows per statement and runs at most PURGE_MAX_CHUNKS_PER_RUN statements
// per run, shared equally by its steps (10 each with today's 4 steps: events, counters, rate limits, issues), plus one
// DELETE of past hub_usage days and one of old alert_counters rows. Workers Free allows 50 D1 queries per invocation.
export const PURGE_CHUNK_ROWS = 1000;
export const PURGE_MAX_CHUNKS_PER_RUN = 40;
// Issues not seen for this many days are purged (same horizon as the counters).
export const ISSUE_RETENTION_DAYS = 90;
// A run stops once D1 reports this many rows written (meta.rows_written: each deleted row plus its index entries),
// a fifth of D1 Free's 100000 a day, so the purge never uses up the writes ingest needs. That is about 5000 event
// rows (4 writes each) or 6600 counter rows (3 each) a day; rows left over go on the next run.
export const PURGE_MAX_ROWS_WRITTEN_PER_RUN = 20000;

// Issues: the per-issue sample of the latest event is at most this many UTF-8 bytes, with at most this many stack lines.
export const ISSUE_SAMPLE_MAX_BYTES = 2048;
export const ISSUE_SAMPLE_STACK_LINES = 10;

// Outgoing webhooks (services/webhooks.ts).
export const WEBHOOK_TIMEOUT_MS = 5000;
export const WEBHOOK_RETRY_DELAY_MS = 2000;
export const WEBHOOK_DELIVERIES_KEPT = 100;
export const MAX_WEBHOOKS = 20;
// 'claude-routine' webhooks start one Claude Code session per POST, which takes seconds to answer and spends the
// owner's subscription: a longer timeout, no retry (the API has no idempotency key) and default daily caps (UTC).
export const ROUTINE_TIMEOUT_MS = 15000;
export const ROUTINE_ISSUE_ALERTS_PER_DAY = 10;
export const ROUTINE_MONITOR_ALERTS_PER_DAY = 5;
export const ROUTINE_API_VERSION = "2026-10-21";

// Triage (services/triage.ts): a 'noise' verdict ignores the issue for this long.
export const NOISE_IGNORE_DAYS = 14;

// Alert notifier (services/notify.ts). At most this many signed webhook POSTs per invocation (each may retry once);
// past it, each webhook gets one digest, and webhooks past this many are logged as skipped.
export const MAX_DELIVERIES_PER_INVOCATION = 5;
// New browser issues alerted per project and UTC day; the next one becomes one notice, then silence.
export const BROWSER_ALERTS_PER_DAY = 5;
// Issue alerts (issue.new, issue.spike, the browser notice) per project and UTC hour; then one notice, then silence.
export const ISSUE_ALERTS_PER_HOUR = 20;
// An existing production issue spikes when its current UTC hour has at least SPIKE_MIN_COUNT events and at least
// SPIKE_FACTOR times its hourly average over the previous 24 hours; at most once per issue and UTC day.
export const SPIKE_MIN_COUNT = 5;
export const SPIKE_FACTOR = 3;
// alert_counters keys start with their UTC date ('YYYY-MM-DD|browser', 'YYYY-MM-DDTHH|issues'); the daily purge
// deletes the ones that start before this many days ago.
export const ALERT_COUNTER_RETENTION_DAYS = 2;

// Uptime monitors (services/monitors.ts). Each monitor runs every interval minutes in its own slot; at most
// MONITORS_PER_MINUTE checks may be due in any one minute (60 / interval checks an hour each, 1200 an hour in all).
// Cost note: a flapping monitor writes about 25-30 D1 rows per down/up pair, and monitor alerts are uncapped by design,
// so a 1-minute monitor flapping all day can cost about 10k rows. Prefer 5+ minute intervals for unstable targets.
export const MONITOR_INTERVALS = [1, 5, 15, 30, 60] as const;
export const MONITOR_DEFAULT_INTERVAL = 15;
export const MONITOR_DEFAULT_TIMEOUT_MS = 10000;
export const MONITOR_MIN_TIMEOUT_MS = 1000;
export const MONITOR_MAX_TIMEOUT_MS = 30000;
export const MONITORS_PER_MINUTE = 20;

// The monitor pass (services/monitor-runner.ts) runs in the per-minute Cron Trigger (wrangler.jsonc). Workers Free
// allows SUBREQUESTS_PER_INVOCATION outgoing fetches per invocation: checks (each hop and retry counts) may use
// MONITOR_PASS_MAX_FETCHES, and the alert deliveries get the rest (at least 5). A check follows at most
// MONITOR_MAX_REDIRECTS redirects by hand; a failure is retried once after MONITOR_RETRY_DELAY_MS when the budget
// allows (otherwise the monitor is marked suspect and the next pass confirms it). MONITOR_PARALLEL checks run at once.
export const SUBREQUESTS_PER_INVOCATION = 50;
export const MONITOR_PASS_MAX_FETCHES = 45;
export const MONITOR_MAX_REDIRECTS = 3;
export const MONITOR_RETRY_DELAY_MS = 5000;
export const MONITOR_PARALLEL = 6;
// The minute (HH:MM UTC) whose cron invocation also runs the daily purge, after the monitor pass and with the D1
// queries the pass left of D1_QUERIES_PER_INVOCATION (services/retention.ts purgeChunkBudget).
export const PURGE_AT_UTC = "03:17";
// D1 queries one Workers Free invocation may send (a batch counts as one; lib/d1-count.ts).
export const D1_QUERIES_PER_INVOCATION = 50;
