import {
  MONITOR_MAX_REDIRECTS,
  MONITOR_PARALLEL,
  MONITOR_PASS_MAX_FETCHES,
  MONITOR_RETRY_DELAY_MS,
  MONITORS_PER_MINUTE,
  SUBREQUESTS_PER_INVOCATION,
} from "../config";
import type { Bindings, ProjectRow } from "../env";
import { logError } from "../http/errors";
import { countQueries } from "../lib/d1-count";
import { newId } from "../lib/tokens";
import { EventIn, type EventInput } from "../schemas";
import type { PendingAlert } from "./alerts";
import { hubEventFingerprint, storeHubEvents } from "./ingest";
import type { MonitorRow } from "./monitors";
import { notify } from "./notify";
import type { FetchBudget } from "./webhooks";

export type CheckResult = { ok: true; status: number } | { ok: false; reason: string };

export interface CheckOptions {
  fetch: typeof fetch;
  /** For the whole check, every hop included. */
  timeoutMs: number;
  /** The one status that counts as up; null: any 2xx or 3xx after the last hop. */
  expectStatus: number | null;
  /** Each hop subtracts 1; a redirect is not followed once it is spent. The caller leaves at least 1 for the first hop. */
  budget: FetchBudget;
}

/**
 * What one pass did: checks started, transitions (down, and up from down), monitors left suspect, due monitors not
 * checked, fetches made, and D1 queries sent (lib/d1-count.ts: a batch is 1), notify's included.
 */
export interface PassReport {
  checked: number;
  down: number;
  up: number;
  suspect: number;
  backlog: number;
  fetches: number;
  queries: number;
}

export interface PassOptions {
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** The hub's public base URL, without a trailing slash (alert payloads link to it). */
  hubUrl: string;
  /** Defaults to a timer; tests pass one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
}

/** The service of the issues monitors open (notify never alerts its issue touches: monitors alert as monitor.*). */
export const UPTIME_SERVICE = "uptime";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "Vigia-Monitor";
/** A check's worst case: the first request plus every redirect it may follow. */
const FETCHES_PER_CHECK = 1 + MONITOR_MAX_REDIRECTS;
/** Fetches the checks never touch, so the alerts can always go out. */
const DELIVERY_RESERVE = SUBREQUESTS_PER_INVOCATION - MONITOR_PASS_MAX_FETCHES;

function classifyError(err: unknown): string {
  const name = typeof err === "object" && err !== null && "name" in err ? String(err.name) : "";
  const message = typeof err === "object" && err !== null && "message" in err ? String(err.message) : String(err);
  if (/dns|resolve|ENOTFOUND|name.*not.*resolved/i.test(message)) return "dns";
  if (/certificate|tls|ssl|handshake/i.test(message)) return "tls";
  if (name === "AbortError" || name === "TimeoutError") return "timeout";
  return "connection";
}

function verdict(status: number, expectStatus: number | null): CheckResult {
  const up = expectStatus !== null ? status === expectStatus : status >= 200 && status < 400;
  if (up) return { ok: true, status };
  // Cloudflare's own answers for an origin it cannot resolve (530) or whose certificate fails (525, 526).
  if (status === 530) return { ok: false, reason: "dns" };
  if (status === 525 || status === 526) return { ok: false, reason: "tls" };
  return { ok: false, reason: `http ${status}` };
}

/** The absolute http(s) URL a redirect points to, or null when there is none to follow. */
function redirectTarget(from: string, location: string | null): string | null {
  if (location === null) return null;
  try {
    const next = new URL(location, from);
    return next.protocol === "https:" || next.protocol === "http:" ? next.href : null;
  } catch {
    return null;
  }
}

/**
 * Requests `url` once (GET), following up to MONITOR_MAX_REDIRECTS redirects by hand, each hop paid from the budget.
 * Up is `expectStatus` on any hop, or else a 2xx/3xx after the last hop (a redirect past the limit or the budget is
 * that last answer). A failure's reason is one of dns, tls, timeout, connection or `http <code>`.
 */
export async function checkUrl(url: string, opts: CheckOptions): Promise<CheckResult> {
  if (opts.budget.remaining <= 0) throw new Error("checkUrl needs at least one fetch of budget");
  const signal = AbortSignal.timeout(opts.timeoutMs);
  let target = url;
  try {
    for (let redirects = 0; ; redirects++) {
      opts.budget.remaining -= 1;
      const res = await opts.fetch(target, { method: "GET", redirect: "manual", signal, headers: { "user-agent": USER_AGENT } });
      void res.body?.cancel().catch(() => {}); // only the status matters; release the connection
      if (opts.expectStatus !== null && res.status === opts.expectStatus) return { ok: true, status: res.status };
      const next = REDIRECT_STATUSES.has(res.status) ? redirectTarget(target, res.headers.get("location")) : null;
      if (next === null || redirects >= MONITOR_MAX_REDIRECTS || opts.budget.remaining <= 0) return verdict(res.status, opts.expectStatus);
      target = next;
    }
  } catch (err) {
    return { ok: false, reason: classifyError(err) };
  }
}

type DueMonitor = MonitorRow & { due_total: number };

/**
 * The monitors this pass checks: suspects first (whatever their slot), then the ones due this minute, at most
 * MONITORS_PER_MINUTE; `due_total` counts them all, past the limit too.
 */
const DUE_SQL = `SELECT *, COUNT(*) OVER () AS due_total FROM monitors
  WHERE disabled_at IS NULL AND (suspect_at IS NOT NULL OR (?1 % interval_minutes) = slot)
  ORDER BY suspect_at IS NULL, suspect_at, created_at, id LIMIT ?2`;

// Down: whoever moves the state to down first opens the incident (changes() is the claim's row count: keep the
// INSERT right after it), unless one is still open (a url change or re-enable reset the state to unknown while the
// monitor was down: the outage goes on). The last statement clears a suspect mark the claim did not (the monitor was
// already down).
const DOWN_CLAIM_SQL = `UPDATE monitors SET state = 'down', last_change_at = ?2, last_error = ?3, suspect_at = NULL
  WHERE id = ?1 AND state != 'down' RETURNING id`;
const INCIDENT_OPEN_SQL = `INSERT INTO monitor_incidents (id, monitor_id, project_id, down_at, reason)
  SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0 AND NOT EXISTS (SELECT 1 FROM monitor_incidents WHERE monitor_id = ?2 AND up_at IS NULL)`;
const SUSPECT_CLEAR_SQL = "UPDATE monitors SET suspect_at = NULL WHERE id = ?1 AND suspect_at IS NOT NULL";

// Up: from down (alerts) or from unknown (silent). Either transition resolves the issue an outage opened (a url
// change or re-enable may have reset a down monitor to unknown) and closes any open incident. The resolve runs only
// when one of the two claims just moved the state (?4 monitor id, ?3 now); it is idempotent through status = 'open'.
const UP_FROM_DOWN_SQL = `UPDATE monitors SET state = 'up', last_change_at = ?2, last_error = NULL, suspect_at = NULL
  WHERE id = ?1 AND state = 'down' RETURNING id`;
const UP_FROM_UNKNOWN_SQL = `UPDATE monitors SET state = 'up', last_change_at = ?2, last_error = NULL, suspect_at = NULL
  WHERE id = ?1 AND state = 'unknown'`;
const ISSUE_RESOLVE_SQL = `UPDATE issues SET status = 'resolved', resolved_at = ?3, resolved_by = 'vigia-monitor', updated_at = ?3
  WHERE project_id = ?1 AND fingerprint = ?2 AND status = 'open'
    AND EXISTS (SELECT 1 FROM monitors WHERE id = ?4 AND state = 'up' AND last_change_at = ?3) RETURNING id`;
const INCIDENT_CLOSE_SQL = "UPDATE monitor_incidents SET up_at = ?2 WHERE monitor_id = ?1 AND up_at IS NULL";

const SUSPECT_MARK_SQL = "UPDATE monitors SET suspect_at = ?2 WHERE id = ?1 AND suspect_at IS NULL";

/** The event a monitor going down stores: its issue is found again by this event's fingerprint on recovery. */
function downEvent(m: MonitorRow, reason: string): EventInput {
  return EventIn.parse({
    service: UPTIME_SERVICE,
    component: m.name,
    type: "error",
    severity: "critical",
    message: `${m.name} is down`,
    environment: "production",
    metadata: { reason, url: m.url },
  });
}

/**
 * Stores the down events of the monitors that just went down, one storeHubEvents batch per project (each opens the
 * monitor's uptime issue, or reopens it as a regression; no issue alert is raised). Returns each monitor's issue id.
 * A failure is logged and leaves that project's ids out: the monitor.down alerts still go out.
 */
async function storeOutages(db: D1Database, wentDown: { m: MonitorRow; reason: string }[], now: Date): Promise<Map<string, string>> {
  const issueIds = new Map<string, string>();
  const byProject = new Map<string, { m: MonitorRow; reason: string }[]>();
  for (const d of wentDown) byProject.set(d.m.project_id, [...(byProject.get(d.m.project_id) ?? []), d]);
  try {
    const { results: projects } = await db
      .prepare("SELECT * FROM projects WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify([...byProject.keys()]))
      .all<ProjectRow>();
    for (const project of projects) {
      try {
        const downs = byProject.get(project.id)!;
        const events = downs.map(({ m, reason }) => downEvent(m, reason));
        // storeHubEvents returns one issue id per fingerprint, in order of first appearance.
        const fingerprints = await Promise.all(events.map((e) => hubEventFingerprint(project.id, e)));
        const { issueIds: ids } = await storeHubEvents(db, project, events, now);
        const order = [...new Set(fingerprints)];
        downs.forEach(({ m }, i) => {
          const id = ids[order.indexOf(fingerprints[i]!)];
          if (id !== undefined) issueIds.set(m.id, id);
        });
      } catch (err) {
        logError("monitor_issue_failed", err);
      }
    }
  } catch (err) {
    logError("monitor_issue_failed", err);
  }
  return issueIds;
}

type Outcome = { kind: "up" } | { kind: "down"; reason: string } | { kind: "suspect" };

const timer = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One cron pass: checks the due monitors (suspects first) MONITOR_PARALLEL at a time within the fetch budget, turns
 * state changes into incidents, uptime issues and monitor.down / monitor.up alerts, and delivers them with the
 * fetches left (at least SUBREQUESTS_PER_INVOCATION - MONITOR_PASS_MAX_FETCHES). Transitions are claimed with
 * conditional UPDATEs, so overlapping passes alert once. A check that cannot be afforded is left for the next pass
 * (logged as monitor_backlog). Errors of one monitor are logged and do not stop the others.
 */
export async function runMonitorPass(env: Bindings, now: Date, opts: PassOptions): Promise<PassReport> {
  const counter = countQueries(env.DB);
  const db = counter.db;
  const f = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const sleep = opts.sleep ?? timer;
  const nowIso = now.toISOString();
  const report: PassReport = { checked: 0, down: 0, up: 0, suspect: 0, backlog: 0, fetches: 0, queries: 0 };
  const alerts: PendingAlert[] = [];
  const wentDown: { m: MonitorRow; reason: string }[] = [];

  const { results: due } = await db.prepare(DUE_SQL).bind(Math.floor(now.getTime() / 60_000), MONITORS_PER_MINUTE).all<DueMonitor>();

  // Each check (and each retry) reserves its worst case before it starts and gives back what it did not use.
  const budget: FetchBudget = { remaining: SUBREQUESTS_PER_INVOCATION };
  const reserve = (): FetchBudget | null => {
    if (budget.remaining < FETCHES_PER_CHECK + DELIVERY_RESERVE) return null;
    budget.remaining -= FETCHES_PER_CHECK;
    return { remaining: FETCHES_PER_CHECK };
  };
  const check = async (m: MonitorRow, slot: FetchBudget): Promise<CheckResult> => {
    try {
      return await checkUrl(m.url, { fetch: f, timeoutMs: m.timeout_ms, expectStatus: m.expect_status, budget: slot });
    } finally {
      budget.remaining += slot.remaining;
    }
  };

  const outcome = async (m: MonitorRow, slot: FetchBudget): Promise<Outcome> => {
    const first = await check(m, slot);
    if (first.ok) return { kind: "up" };
    // Already down: nothing to confirm. A suspect from an earlier pass: this failure is the confirmation.
    if (m.state === "down" || m.suspect_at !== null) return { kind: "down", reason: first.reason };
    await sleep(MONITOR_RETRY_DELAY_MS);
    const retry = reserve();
    if (!retry) return { kind: "suspect" };
    const second = await check(m, retry);
    return second.ok ? { kind: "up" } : { kind: "down", reason: second.reason };
  };

  const markUp = async (m: MonitorRow): Promise<void> => {
    if (m.state === "up" && m.suspect_at === null) return; // the usual case writes nothing
    const fingerprint = await hubEventFingerprint(m.project_id, downEvent(m, ""));
    const [fromDown, , resolved] = await db.batch<{ id: string }>([
      db.prepare(UP_FROM_DOWN_SQL).bind(m.id, nowIso),
      db.prepare(UP_FROM_UNKNOWN_SQL).bind(m.id, nowIso),
      db.prepare(ISSUE_RESOLVE_SQL).bind(m.project_id, fingerprint, nowIso, m.id),
      db.prepare(INCIDENT_CLOSE_SQL).bind(m.id, nowIso),
      db.prepare(SUSPECT_CLEAR_SQL).bind(m.id),
    ]);
    if (fromDown!.results.length === 0) return;
    report.up++;
    alerts.push({
      kind: "monitor",
      change: { monitorId: m.id, projectId: m.project_id, name: m.name, url: m.url, state: "up", reason: null, issueId: resolved!.results[0]?.id ?? null, at: nowIso },
    });
  };

  const markDown = async (m: MonitorRow, reason: string): Promise<void> => {
    if (m.state === "down" && m.suspect_at === null) return;
    const [claim] = await db.batch<{ id: string }>([
      db.prepare(DOWN_CLAIM_SQL).bind(m.id, nowIso, reason),
      db.prepare(INCIDENT_OPEN_SQL).bind(newId("inc"), m.id, m.project_id, nowIso, reason),
      db.prepare(SUSPECT_CLEAR_SQL).bind(m.id),
    ]);
    if (claim!.results.length > 0) wentDown.push({ m, reason });
  };

  const run = async (m: MonitorRow, slot: FetchBudget): Promise<void> => {
    try {
      const o = await outcome(m, slot);
      if (o.kind === "up") await markUp(m);
      else if (o.kind === "down") await markDown(m, o.reason);
      else if ((await db.prepare(SUSPECT_MARK_SQL).bind(m.id, nowIso).run()).meta.changes > 0) report.suspect++;
    } catch (err) {
      logError("monitor_check_failed", err);
    }
  };

  let affordable = true;
  for (let i = 0; i < due.length && affordable; i += MONITOR_PARALLEL) {
    const group: Promise<void>[] = [];
    for (const m of due.slice(i, i + MONITOR_PARALLEL)) {
      const slot = reserve();
      if (!slot) {
        affordable = false;
        break;
      }
      report.checked++;
      group.push(run(m, slot));
    }
    await Promise.all(group);
  }

  report.backlog = Math.max(0, (due[0]?.due_total ?? 0) - report.checked);
  if (report.backlog > 0) console.warn("monitor_backlog", report.backlog);

  if (wentDown.length > 0) {
    report.down = wentDown.length;
    const issueIds = await storeOutages(db, wentDown, now);
    for (const { m, reason } of wentDown) {
      alerts.push({
        kind: "monitor",
        change: { monitorId: m.id, projectId: m.project_id, name: m.name, url: m.url, state: "down", reason, issueId: issueIds.get(m.id) ?? null, at: nowIso },
      });
    }
  }

  if (alerts.length > 0) await notify({ ...env, DB: db }, alerts, { budget, fetch: f, hubUrl: opts.hubUrl, now });
  report.fetches = SUBREQUESTS_PER_INVOCATION - budget.remaining;
  report.queries = counter.count();
  return report;
}
