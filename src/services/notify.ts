import {
  BROWSER_ALERTS_PER_DAY,
  ISSUE_ALERTS_PER_HOUR,
  MAX_DELIVERIES_PER_INVOCATION,
  RESERVED_SERVICE,
  SPIKE_FACTOR,
  SPIKE_MIN_COUNT,
} from "../config";
import type { Bindings } from "../env";
import { logError } from "../http/errors";
import { severityRank } from "../lib/severity";
import { hourBucket } from "../lib/time";
import { newId } from "../lib/tokens";
import type { IssueTouch, MonitorChange, PendingAlert } from "./alerts";
import { deliver, deliveryLogStmts, hookWants, listActiveWebhookRows, type AlertType, type DeliveryResult, type FetchBudget, type WebhookRow } from "./webhooks";

/** Deliveries by outcome (`skipped`: logged without a fetch), and alerts the rules and caps dropped. */
export interface NotifyReport {
  sent: number;
  failed: number;
  skipped: number;
  suppressed: number;
}

export interface NotifyOptions {
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
  now?: Date;
  /** Shared by every delivery of the run; defaults to two fetches (one retry) per allowed delivery. */
  budget?: FetchBudget;
  /** The hub's public base URL, without a trailing slash (routes/public.ts baseUrl). */
  hubUrl: string;
}

/** A webhook body without `hub` (a digest item); `hub` is added when it is sent on its own. */
type Payload = { type: AlertType; timestamp: string } & Record<string, unknown>;

interface Message {
  type: AlertType;
  /** null: a hub-wide alert, routed to unscoped webhooks only. */
  projectId: string | null;
  payload: Payload;
}

type Candidate =
  | { kind: "new" | "regressed" | "escalated" | "spike"; touch: IssueTouch }
  | { kind: "monitor"; change: MonitorChange }
  | { kind: "hub"; day: string; budget: number };

/** All issue alerts and the browser notice count against the hourly issue cap. */
interface Capped {
  message: Message;
  /** An issue.new to mark in last_notified once it survives the caps. */
  newIssueId?: string;
}

const SPIKE_READ_SQL = `SELECT i.id,
    json_extract(i.last_notified, '$.spike') AS spike_day,
    COALESCE((SELECT SUM(c.count) FROM event_counters c WHERE c.fingerprint = i.fingerprint AND c.hour = ?2 AND c.project_id = i.project_id), 0) AS cur,
    COALESCE((SELECT SUM(c.count) FROM event_counters c WHERE c.fingerprint = i.fingerprint AND c.hour >= ?3 AND c.hour < ?2 AND c.project_id = i.project_id), 0) AS prev
  FROM issues i WHERE i.id IN (SELECT value FROM json_each(?1))`;

/** Whoever sets today's spike mark first sends the spike. */
const SPIKE_CLAIM_SQL = `UPDATE issues SET last_notified = json_set(last_notified, '$.spike', ?2)
  WHERE id = ?1 AND json_extract(last_notified, '$.spike') IS NOT ?2 RETURNING id`;

const COUNTER_SQL = `INSERT INTO alert_counters (project_id, key, count) VALUES (?1, ?2, ?3)
  ON CONFLICT(project_id, key) DO UPDATE SET count = count + excluded.count RETURNING count`;

/**
 * The hourly issue counter, in the same batch right after the browser counter (?4): adds the non-browser alerts (?3)
 * plus the browser ones that survived the browser cap (positions up to ?5 among the ?6 just added: sent or the notice).
 * Writes nothing when that sum is 0.
 */
const HOURLY_COUNTER_SQL = `INSERT INTO alert_counters (project_id, key, count)
  SELECT ?1, ?2, inc FROM (
    SELECT ?3 + MAX(0, MIN(n, ?5) - (n - ?6)) AS inc
    FROM (SELECT COALESCE((SELECT count FROM alert_counters WHERE project_id = ?1 AND key = ?4), 0) AS n)
  ) WHERE inc > 0
  ON CONFLICT(project_id, key) DO UPDATE SET count = count + excluded.count RETURNING count`;

const MARK_NEW_SQL = "UPDATE issues SET last_notified = json_set(last_notified, '$.new', ?2) WHERE id = ?1";

function classify(t: IssueTouch, now: Date): "new" | "regressed" | "escalated" | "spike" | null {
  if (t.service === "uptime") return null; // monitors alert as monitor.*
  if (severityRank(t.severity) < severityRank("error")) return null; // info and warning never alert, new or spiking
  const production = t.environment === "production";
  if (t.isNew) return production || t.service === RESERVED_SERVICE ? "new" : null;
  if (t.isRegressed) return production || t.service === RESERVED_SERVICE ? "regressed" : null;
  if (t.isEscalated) return production || t.service === RESERVED_SERVICE ? "escalated" : null;
  // A young issue was already announced as new, and its 24 h baseline is 0 by construction: never a spike yet.
  if (!production || now.getTime() - Date.parse(t.firstSeen) < 24 * 3_600_000) return null;
  return "spike";
}

function issueBody(t: IssueTouch, hubUrl: string) {
  return {
    issue: {
      id: t.issueId,
      service: t.service,
      component: t.component,
      severity: t.severity,
      source: t.source,
      environment: t.environment,
      count: t.eventCount,
      first_seen: t.firstSeen,
      last_seen: t.lastSeen,
      release: t.release,
      url: `${hubUrl}/api/v1/issues/${t.issueId}`,
    },
    // The only place event text goes: summaries are built from hub-controlled values.
    untrusted: { title: t.title },
  };
}

function withHub(p: Payload, hub: string): Payload {
  const { type, timestamp, ...rest } = p;
  return { type, timestamp, hub, ...rest };
}

/**
 * Turns the alerts one request raised into signed webhook deliveries: production-only issue.new (plus the hub's own
 * alerts), at most one spike per issue and day, the browser and hourly caps, routing by project and subscribed type,
 * and one digest per webhook past MAX_DELIVERIES_PER_INVOCATION deliveries. Never throws: errors are logged as
 * notify_failed. Alerts no rule lets through cost no D1; with no active webhook, only the webhook list is read.
 */
export async function notify(env: Bindings, alerts: PendingAlert[], opts: NotifyOptions): Promise<NotifyReport> {
  const report: NotifyReport = { sent: 0, failed: 0, skipped: 0, suppressed: 0 };
  try {
    await run(env.DB, alerts, opts, report);
  } catch (err) {
    logError("notify_failed", err);
  }
  return report;
}

type Routed = { hook: WebhookRow; messages: Message[] };

/**
 * Drops the messages past a webhook's daily caps (monitor alerts have their own, so a day of errors never hides an
 * outage). Counts live in alert_counters under the webhook's id; the upsert returns the new total, so concurrent runs
 * never both take the last place. `overCap` has one entry per webhook that lost messages, for its delivery log. A
 * webhook without caps costs no D1.
 */
async function applyDailyCaps(db: D1Database, routed: Routed[], today: string): Promise<{ perHook: Routed[]; overCap: { hook: WebhookRow; type: AlertType }[] }> {
  const kindOf = (m: Message) => (m.type === "monitor.down" || m.type === "monitor.up" ? "monitors" : "issues");
  const claims = routed.flatMap(({ hook, messages }) =>
    (["issues", "monitors"] as const).flatMap((kind) => {
      const cap = kind === "issues" ? hook.daily_issue_cap : hook.daily_monitor_cap;
      const n = messages.filter((m) => kindOf(m) === kind).length;
      return cap === null || n === 0 ? [] : [{ hook, kind, cap, n }];
    }),
  );
  if (claims.length === 0) return { perHook: routed, overCap: [] };
  const counts = await db.batch<{ count: number }>(claims.map((c) => db.prepare(COUNTER_SQL).bind(c.hook.id, `${today}|${c.kind}`, c.n)));
  const room = new Map(claims.map((c, i) => [`${c.hook.id}|${c.kind}`, Math.max(0, c.cap - (counts[i]!.results[0]!.count - c.n))]));
  const overCap: { hook: WebhookRow; type: AlertType }[] = [];
  const perHook = routed.map(({ hook, messages }) => {
    const dropped: Message[] = [];
    const kept = messages.filter((m) => {
      const key = `${hook.id}|${kindOf(m)}`;
      const left = room.get(key);
      if (left === undefined) return true;
      if (left > 0) {
        room.set(key, left - 1);
        return true;
      }
      dropped.push(m);
      return false;
    });
    if (dropped.length > 0) overCap.push({ hook, type: dropped[0]!.type });
    return { hook, messages: kept };
  });
  return { perHook: perHook.filter((h) => h.messages.length > 0), overCap };
}

async function run(db: D1Database, alerts: PendingAlert[], opts: NotifyOptions, report: NotifyReport): Promise<void> {
  const now = opts.now ?? new Date();
  // Rule 1: which alerts may become messages. Most ingest requests raise none, and then cost no D1 at all.
  const candidates: Candidate[] = [];
  const spikeSeen = new Set<string>();
  for (const a of alerts) {
    if (a.kind === "monitor") candidates.push({ kind: "monitor", change: a.change });
    else if (a.kind === "hub_budget") candidates.push({ kind: "hub", day: a.day, budget: a.budget });
    else {
      const kind = classify(a.touch, now);
      if (kind === null || (kind === "spike" && spikeSeen.has(a.touch.issueId))) report.suppressed++;
      else {
        if (kind === "spike") spikeSeen.add(a.touch.issueId);
        candidates.push({ kind, touch: a.touch });
      }
    }
  }
  if (candidates.length === 0) return;
  // With no active webhook, nothing is counted or marked: caps are spent only on alerts someone can receive.
  const hooks = await listActiveWebhookRows(db);
  if (hooks.length === 0) return;
  const timestamp = now.toISOString();
  const today = timestamp.slice(0, 10);
  const hour = hourBucket(timestamp);

  // One read: project slugs, and the spike candidates' counters for this hour and the 24 before it.
  const projectIds = [...new Set(candidates.flatMap((c) => (c.kind === "monitor" ? [c.change.projectId] : c.kind === "hub" ? [] : [c.touch.projectId])))];
  const spikeIds = [...spikeSeen];
  const reads: D1PreparedStatement[] = [];
  if (projectIds.length > 0) reads.push(db.prepare("SELECT id, slug FROM projects WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(projectIds)));
  if (spikeIds.length > 0) reads.push(db.prepare(SPIKE_READ_SQL).bind(JSON.stringify(spikeIds), hour, hourBucket(new Date(now.getTime() - 24 * 3_600_000).toISOString())));
  const readResults = reads.length > 0 ? await db.batch<Record<string, unknown>>(reads) : [];
  const slugs = new Map<string, string>();
  const spikeCounts = new Map<string, number>();
  let r = 0;
  if (projectIds.length > 0) for (const row of readResults[r++]!.results as { id: string; slug: string }[]) slugs.set(row.id, row.slug);
  if (spikeIds.length > 0) {
    for (const row of readResults[r++]!.results as { id: string; spike_day: string | null; cur: number; prev: number }[]) {
      if (row.spike_day !== today && row.cur >= SPIKE_MIN_COUNT && row.cur * 24 >= SPIKE_FACTOR * row.prev) spikeCounts.set(row.id, row.cur);
    }
  }

  // Rule 2: the qualifying spikes are claimed with a conditional UPDATE; only the winners send.
  const spikeWinners = new Set<string>();
  if (spikeCounts.size > 0) {
    const ids = [...spikeCounts.keys()];
    const claimed = await db.batch<{ id: string }>(ids.map((id) => db.prepare(SPIKE_CLAIM_SQL).bind(id, today)));
    claimed.forEach((res, i) => {
      if (res.results.length > 0) spikeWinners.add(ids[i]!);
    });
  }

  const slug = (projectId: string) => slugs.get(projectId) ?? projectId;
  const notice = (projectId: string, kind: "browser_cap" | "hourly_cap"): Message => {
    const nextHour = String((now.getUTCHours() + 1) % 24).padStart(2, "0");
    const summary =
      kind === "browser_cap"
        ? `${slug(projectId)}: more than ${BROWSER_ALERTS_PER_DAY} browser errors today; see list_issues`
        : `${slug(projectId)}: more than ${ISSUE_ALERTS_PER_HOUR} issue alerts this hour; muted until ${nextHour}:00 UTC`;
    return { type: "notice", projectId, payload: { type: "notice", timestamp, project: slug(projectId), summary, notice: { kind } } };
  };

  // Messages in alert order; issue messages wait for the caps (rules 3 and 4).
  type Slot = { message: Message } | { capped: Capped; browser: boolean };
  const slots: Slot[] = [];
  for (const c of candidates) {
    if (c.kind === "monitor") {
      const m = c.change;
      const name = `[${m.state}] ${slug(m.projectId)} · ${m.name}: ${m.url}`;
      const summary = m.state === "down" ? `${name} is down${m.reason ? ` (${m.reason})` : ""}` : `${name} is back up`;
      const monitor = { id: m.monitorId, name: m.name, url: m.url, state: m.state, reason: m.reason, issue_id: m.issueId };
      const type = m.state === "down" ? "monitor.down" : "monitor.up";
      slots.push({ message: { type, projectId: m.projectId, payload: { type, timestamp, project: slug(m.projectId), summary, monitor } } });
    } else if (c.kind === "hub") {
      const summary = `[warning] hub: daily budget of ${c.budget} events reached; events are refused until 00:00 UTC`;
      slots.push({ message: { type: "hub.budget", projectId: null, payload: { type: "hub.budget", timestamp, summary, budget: { day: c.day, events: c.budget } } } });
    } else {
      const t = c.touch;
      const head = `[${t.severity}] ${slug(t.projectId)} · ${t.service}/${t.component}`;
      if (c.kind === "spike") {
        const count = spikeCounts.get(t.issueId);
        if (count === undefined || !spikeWinners.has(t.issueId)) {
          report.suppressed++;
          continue;
        }
        const summary = `${head} · spike: ${count} events in the last hour`;
        const payload: Payload = { type: "issue.spike", timestamp, project: slug(t.projectId), summary, ...issueBody(t, opts.hubUrl) };
        slots.push({ capped: { message: { type: "issue.spike", projectId: t.projectId, payload } }, browser: false });
      } else if (c.kind === "regressed") {
        const summary = `${head}: resolved error is back${t.environment ? ` in ${t.environment}` : ""} (${t.source})`;
        const payload: Payload = { type: "issue.regressed", timestamp, project: slug(t.projectId), summary, ...issueBody(t, opts.hubUrl) };
        slots.push({ capped: { message: { type: "issue.regressed", projectId: t.projectId, payload } }, browser: t.source === "browser" });
      } else if (c.kind === "escalated") {
        const summary = `${head}: severity increased to ${t.severity}${t.environment ? ` in ${t.environment}` : ""} (${t.source})`;
        const payload: Payload = { type: "issue.escalated", timestamp, project: slug(t.projectId), summary, ...issueBody(t, opts.hubUrl) };
        slots.push({ capped: { message: { type: "issue.escalated", projectId: t.projectId, payload } }, browser: t.source === "browser" });
      } else {
        const summary = `${head}: new error${t.environment ? ` in ${t.environment}` : ""} (${t.source})`;
        const payload: Payload = { type: "issue.new", timestamp, project: slug(t.projectId), summary, ...issueBody(t, opts.hubUrl) };
        slots.push({ capped: { message: { type: "issue.new", projectId: t.projectId, payload }, newIssueId: t.issueId }, browser: t.source === "browser" });
      }
    }
  }

  // Rules 3 and 4: one upsert per counter, all in one batch, then each capped message reads its position.
  const perProject = new Map<string, { browser: number[]; other: number }>();
  slots.forEach((s, i) => {
    if (!("capped" in s)) return;
    const pid = s.capped.message.projectId!;
    const p = perProject.get(pid) ?? { browser: [], other: 0 };
    if (s.browser) p.browser.push(i);
    else p.other++;
    perProject.set(pid, p);
  });
  const browserKey = `${today}|browser`;
  const hourlyKey = `${hour}|issues`;
  const counterStmts: D1PreparedStatement[] = [];
  const counterIndex = new Map<string, { browser?: number; hourly: number }>();
  for (const [pid, p] of perProject) {
    const at: { browser?: number; hourly: number } = { hourly: -1 };
    if (p.browser.length > 0) {
      at.browser = counterStmts.length;
      counterStmts.push(db.prepare(COUNTER_SQL).bind(pid, browserKey, p.browser.length));
    }
    at.hourly = counterStmts.length;
    counterStmts.push(db.prepare(HOURLY_COUNTER_SQL).bind(pid, hourlyKey, p.other, browserKey, BROWSER_ALERTS_PER_DAY + 1, p.browser.length));
    counterIndex.set(pid, at);
  }
  const counters = counterStmts.length > 0 ? await db.batch<{ count: number }>(counterStmts) : [];

  const final: Message[] = [];
  const markNew: string[] = [];
  const keep = new Map<number, Capped>(); // slot index -> what survived the browser cap
  for (const [pid, p] of perProject) {
    const at = counterIndex.get(pid)!;
    if (at.browser !== undefined) {
      const total = counters[at.browser]!.results[0]!.count;
      p.browser.forEach((slotIndex, k) => {
        const pos = total - p.browser.length + k + 1;
        if (pos <= BROWSER_ALERTS_PER_DAY) keep.set(slotIndex, (slots[slotIndex] as { capped: Capped }).capped);
        else if (pos === BROWSER_ALERTS_PER_DAY + 1) keep.set(slotIndex, { message: notice(pid, "browser_cap") });
        else report.suppressed++;
      });
    }
  }
  // The hourly positions, per project, in slot order (the SQL added exactly this many).
  const hourlySeen = new Map<string, number>();
  const hourlyTotal = new Map<string, number>();
  slots.forEach((s, i) => {
    if (!("capped" in s)) return;
    const pid = s.capped.message.projectId!;
    if (s.browser && !keep.has(i)) return;
    hourlyTotal.set(pid, (hourlyTotal.get(pid) ?? 0) + 1);
  });
  slots.forEach((s, i) => {
    if (!("capped" in s)) {
      final.push(s.message);
      return;
    }
    const capped = s.browser ? keep.get(i) : s.capped;
    if (!capped) return; // past the browser notice, already counted
    const pid = s.capped.message.projectId!;
    const added = hourlyTotal.get(pid)!;
    const total = counters[counterIndex.get(pid)!.hourly]!.results[0]!.count;
    const pos = total - added + (hourlySeen.get(pid) ?? 0) + 1;
    hourlySeen.set(pid, (hourlySeen.get(pid) ?? 0) + 1);
    if (pos <= ISSUE_ALERTS_PER_HOUR) {
      final.push(capped.message);
      if (capped.newIssueId) markNew.push(capped.newIssueId);
    } else if (pos === ISSUE_ALERTS_PER_HOUR + 1) final.push(notice(pid, "hourly_cap"));
    else report.suppressed++;
  });

  // Rules 5 and 6: route, apply each webhook's own daily caps, then one digest per webhook when there are too many.
  const routed = hooks
    .map((hook) => ({ hook, messages: final.filter((m) => (hook.project_id === null || hook.project_id === m.projectId) && hookWants(hook, m.type)) }))
    .filter((h) => h.messages.length > 0);
  const { perHook, overCap } = await applyDailyCaps(db, routed, today);
  const pairs = perHook.reduce((n, h) => n + h.messages.length, 0);
  let sends: { hook: WebhookRow; type: AlertType; payload: Payload }[];
  let skipped: WebhookRow[] = [];
  if (pairs <= MAX_DELIVERIES_PER_INVOCATION) {
    sends = perHook.flatMap(({ hook, messages }) => messages.map((m) => ({ hook, type: m.type, payload: withHub(m.payload, opts.hubUrl) })));
  } else {
    const digests = perHook.map(({ hook, messages }) => ({
      hook,
      type: "digest" as const,
      payload: {
        type: "digest" as const,
        timestamp,
        hub: opts.hubUrl,
        summary: `${messages.length} alert${messages.length === 1 ? "" : "s"}`,
        items: messages.map((m) => m.payload),
      },
    }));
    sends = digests.slice(0, MAX_DELIVERIES_PER_INVOCATION);
    skipped = digests.slice(MAX_DELIVERIES_PER_INVOCATION).map((d) => d.hook);
  }

  // The writes that follow the decisions (issue.new marks, skipped deliveries), alongside the deliveries.
  const writes: D1PreparedStatement[] = [
    ...markNew.map((id) => db.prepare(MARK_NEW_SQL).bind(id, timestamp)),
    ...skipped.flatMap((hook) =>
      deliveryLogStmts(db, hook.id, { id: newId("msg"), type: "digest", status: "skipped", http_status: null, attempts: 0, error: "delivery_cap", created_at: timestamp }),
    ),
  ];
  writes.push(
    ...overCap.flatMap(({ hook, type }) =>
      deliveryLogStmts(db, hook.id, { id: newId("msg"), type, status: "skipped", http_status: null, attempts: 0, error: "daily_cap", created_at: timestamp }),
    ),
  );
  const budget = opts.budget ?? { remaining: MAX_DELIVERIES_PER_INVOCATION * 2 };
  const f = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const [written, ...delivered] = await Promise.allSettled<unknown>([
    writes.length > 0 ? db.batch(writes) : Promise.resolve(),
    ...sends.map((s) => deliver(db, s.hook, s.type, s.payload, { fetch: f, now, budget })),
  ]);
  if (written!.status === "rejected") logError("notify_failed", written!.reason);
  else report.skipped += skipped.length + overCap.length;
  for (const d of delivered) {
    if (d.status === "rejected") {
      logError("notify_failed", d.reason);
      report.failed++;
      continue;
    }
    const status = (d.value as DeliveryResult).status;
    if (status === "delivered") report.sent++;
    else if (status === "failed") report.failed++;
    else report.skipped++;
  }
}
