import { MONITOR_DEFAULT_INTERVAL, MONITOR_DEFAULT_TIMEOUT_MS, MONITOR_INTERVALS, MONITORS_PER_MINUTE } from "../config";
import { ApiError, clip } from "../http/errors";
import { newId } from "../lib/tokens";
import type { MonitorInputT } from "../schemas";
import { requireProjectRow } from "./projects";

export interface MonitorRow {
  id: string;
  project_id: string;
  name: string;
  url: string;
  interval_minutes: number;
  slot: number;
  expect_status: number | null;
  timeout_ms: number;
  state: "unknown" | "up" | "down";
  suspect_at: string | null;
  last_change_at: string | null;
  last_error: string | null;
  created_at: string;
  disabled_at: string | null;
}

export interface IncidentView {
  down_at: string;
  up_at: string | null;
  reason: string;
}

export interface MonitorView extends Omit<MonitorRow, "id" | "project_id"> {
  project: string;
  recent_incidents: IncidentView[];
}

const RECENT_INCIDENTS = 5;
const MINUTES_PER_HOUR = 60;
export const CHECKS_PER_HOUR_CAPACITY = MONITORS_PER_MINUTE * MINUTES_PER_HOUR;

/** Whether a monitor runs in the given minute (minuteEpoch = floor(epochMs / 60000)). */
export function isDue(minuteEpoch: number, interval: number, slot: number): boolean {
  return minuteEpoch % interval === slot;
}

/** Number of monitors due in each minute of the hour (60 is divisible by every interval, so the pattern repeats hourly). */
export function minuteLoads(monitors: { interval_minutes: number; slot: number }[]): number[] {
  const loads = new Array<number>(MINUTES_PER_HOUR).fill(0);
  for (const m of monitors) {
    for (let minute = m.slot; minute < MINUTES_PER_HOUR; minute += m.interval_minutes) loads[minute]! += 1;
  }
  return loads;
}

/**
 * The slot in [0, interval) whose minutes have the lowest maximum load (lowest slot on a tie), and that maximum.
 * The new monitor fits when `peak + 1 <= MONITORS_PER_MINUTE`.
 */
export function pickSlot(loads: number[], interval: number): { slot: number; peak: number } {
  let best = { slot: 0, peak: Number.POSITIVE_INFINITY };
  for (let slot = 0; slot < interval; slot++) {
    let peak = 0;
    for (let minute = slot; minute < MINUTES_PER_HOUR; minute += interval) peak = Math.max(peak, loads[minute]!);
    if (peak < best.peak) best = { slot, peak };
  }
  return best;
}

function checksPerHour(monitors: { interval_minutes: number }[]): number {
  return monitors.reduce((sum, m) => sum + MINUTES_PER_HOUR / m.interval_minutes, 0);
}

function view(row: MonitorRow, project: string, recent: IncidentView[]): MonitorView {
  const { id: _id, project_id: _projectId, ...rest } = row;
  return { project, ...rest, recent_incidents: recent };
}

/** Monitors of one project (by slug) or of every project, with their last 5 incidents each. */
export async function listMonitors(db: D1Database, slug?: string): Promise<MonitorView[]> {
  const projectId = slug === undefined ? null : (await requireProjectRow(db, slug)).id;
  const where = projectId === null ? "" : "WHERE m.project_id = ?";
  const bind = projectId === null ? [] : [projectId];
  const { results } = await db
    .prepare(`SELECT m.*, p.slug AS project_slug FROM monitors m JOIN projects p ON p.id = m.project_id ${where} ORDER BY p.slug, m.name`)
    .bind(...bind)
    .all<MonitorRow & { project_slug: string }>();
  const incidentWhere = projectId === null ? "" : "WHERE project_id = ?";
  const incidents = await db
    .prepare(
      `SELECT monitor_id, down_at, up_at, reason FROM (
         SELECT monitor_id, down_at, up_at, reason, ROW_NUMBER() OVER (PARTITION BY monitor_id ORDER BY down_at DESC) AS rn
         FROM monitor_incidents ${incidentWhere}
       ) WHERE rn <= ${RECENT_INCIDENTS} ORDER BY monitor_id, down_at DESC`,
    )
    .bind(...bind)
    .all<IncidentView & { monitor_id: string }>();
  const byMonitor = new Map<string, IncidentView[]>();
  for (const { monitor_id, ...inc } of incidents.results) {
    const list = byMonitor.get(monitor_id) ?? [];
    list.push(inc);
    byMonitor.set(monitor_id, list);
  }
  return results.map(({ project_slug, ...row }) => view(row, project_slug, byMonitor.get(row.id) ?? []));
}

/**
 * Capacity is best effort: the read of the current load and the write are not atomic, so two concurrent PUTs can pick
 * the same slot and a minute can briefly hold more than MONITORS_PER_MINUTE monitors. The cron pass caps each pass
 * itself, so an overshoot only defers checks.
 */
export async function upsertMonitor(
  db: D1Database,
  slug: string,
  name: string,
  input: MonitorInputT,
): Promise<{ monitor: MonitorView; created: boolean }> {
  const project = await requireProjectRow(db, slug);
  const { results: active } = await db
    .prepare("SELECT * FROM monitors WHERE project_id = ?")
    .bind(project.id)
    .all<MonitorRow>();
  // Capacity is hub-wide: the cron pass checks every project's monitors in the same minute.
  const { results: all } = await db
    .prepare("SELECT id, interval_minutes, slot FROM monitors WHERE disabled_at IS NULL")
    .all<Pick<MonitorRow, "id" | "interval_minutes" | "slot">>();
  const existing = active.find((m) => m.name === name) ?? null;

  const interval = input.interval_minutes ?? existing?.interval_minutes ?? MONITOR_DEFAULT_INTERVAL;
  const timeout = input.timeout_ms ?? existing?.timeout_ms ?? MONITOR_DEFAULT_TIMEOUT_MS;
  const expect = input.expect_status === undefined ? (existing?.expect_status ?? null) : input.expect_status;

  let slot = existing?.slot ?? 0;
  if (!existing || existing.interval_minutes !== interval || existing.disabled_at !== null) {
    const others = all.filter((m) => m.id !== existing?.id);
    const pick = pickSlot(minuteLoads(others), interval);
    if (pick.peak + 1 > MONITORS_PER_MINUTE) {
      throw new ApiError(409, "monitor_capacity", `No room for a monitor every ${interval} minute(s): some minute would run more than ${MONITORS_PER_MINUTE} checks.`, {
        checks_per_hour_used: checksPerHour(others),
        checks_per_hour_capacity: CHECKS_PER_HOUR_CAPACITY,
        hint: "Delete a monitor or use a longer interval_minutes (5, 15, 30 or 60) for this one.",
      });
    }
    slot = pick.slot;
  }

  const now = new Date().toISOString();
  if (existing) {
    // A new url or a re-enabled monitor starts over: a stale down state of the old target must not carry over.
    const reset = input.url !== existing.url || existing.disabled_at !== null;
    await db
      .prepare(
        `UPDATE monitors SET url = ?, interval_minutes = ?, slot = ?, expect_status = ?, timeout_ms = ?, disabled_at = NULL${
          reset ? ", state = 'unknown', suspect_at = NULL, last_error = NULL" : ""
        } WHERE id = ?`,
      )
      .bind(input.url, interval, slot, expect, timeout, existing.id)
      .run();
  } else {
    try {
      await db
        .prepare(
          "INSERT INTO monitors (id, project_id, name, url, interval_minutes, slot, expect_status, timeout_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(newId("mon"), project.id, name, input.url, interval, slot, expect, timeout, now)
        .run();
    } catch (err) {
      // A concurrent PUT of the same name won the race (UNIQUE (project_id, name)).
      if (/UNIQUE/i.test(String(err instanceof Error ? `${err.message} ${err.cause ?? ""}` : err))) {
        throw new ApiError(409, "monitor_conflict", `Monitor '${clip(name)}' was created at the same time by another request.`, {
          hint: "Retry the same PUT: it will update the existing monitor.",
        });
      }
      throw err;
    }
  }
  const monitor = (await listMonitors(db, slug)).find((m) => m.name === name)!;
  return { monitor, created: !existing };
}

export async function deleteMonitor(db: D1Database, slug: string, name: string): Promise<void> {
  const project = await requireProjectRow(db, slug);
  const row = await db.prepare("SELECT id FROM monitors WHERE project_id = ? AND name = ?").bind(project.id, name).first<{ id: string }>();
  if (!row) {
    throw new ApiError(404, "monitor_not_found", `No monitor named '${clip(name)}' in project '${clip(slug)}'.`, {
      hint: `GET /api/v1/projects/${slug}/monitors lists them`,
    });
  }
  // The issue a monitor opened stays as it is: it records what happened.
  await db.batch([
    db.prepare("DELETE FROM monitor_incidents WHERE monitor_id = ?").bind(row.id),
    db.prepare("DELETE FROM monitors WHERE id = ?").bind(row.id),
  ]);
}
