import { HUB_EXCEPTIONS_PER_DAY } from "../config";
import type { ProjectRow } from "../env";
import { severityRank } from "../lib/severity";
import type { IssueTouch } from "./alerts";
import { issueTouchFromRow, issueUpsertStmts, type IssueEvent, type IssueUpsertRow } from "./issue-upsert";

// Not in hub-budget.ts: that module is imported by ratelimit.ts, which issue-upsert.ts imports (an import cycle).

const ERROR_RANK = severityRank("error");

/**
 * A new problem is never lost: when a project or hub limit refused a request, its events that are server-side, at
 * least `error` and of a fingerprint the project has no issue for still open that issue (event_count = events of that
 * fingerprint in the request). No event row and no counters are written, and the project's new-issue cap does not
 * apply: the exception has its own cap, HUB_EXCEPTIONS_PER_DAY new issues per hub per UTC day (`hub_usage.exceptions`).
 * Nothing qualifying costs no query; otherwise one read and one atomic batch. Concurrent refused requests may overshoot
 * the cap by up to 50 fingerprints each (a batch): accepted, like the new-issue cap.
 */
export async function admitNewIssuesPastLimit(db: D1Database, project: ProjectRow, prepared: IssueEvent[], now: Date): Promise<IssueTouch[]> {
  const candidates = prepared.filter((e) => !e.browser && severityRank(e.severity) >= ERROR_RANK);
  if (candidates.length === 0) return [];
  const day = now.toISOString().slice(0, 10);
  const fps = [...new Set(candidates.map((e) => e.fingerprint))];
  const { results } = await db
    .prepare(
      `SELECT fingerprint, NULL AS used FROM issues WHERE project_id = ?1 AND fingerprint IN (SELECT value FROM json_each(?2))
       UNION ALL
       SELECT NULL AS fingerprint, count AS used FROM hub_usage WHERE day = ?3 AND key = 'exceptions'`,
    )
    .bind(project.id, JSON.stringify(fps), day)
    .all<{ fingerprint: string | null; used: number | null }>();
  const known = new Set<string>();
  let room = HUB_EXCEPTIONS_PER_DAY;
  for (const r of results) {
    if (r.fingerprint !== null) known.add(r.fingerprint);
    else room = Math.max(0, HUB_EXCEPTIONS_PER_DAY - (r.used ?? 0));
  }
  const admitted = new Set(fps.filter((fp) => !known.has(fp)).slice(0, room));
  if (admitted.size === 0) return [];
  const stmts = issueUpsertStmts(db, project.id, candidates.filter((e) => admitted.has(e.fingerprint)), now.toISOString());
  const out = await db.batch<IssueUpsertRow>([
    ...stmts,
    db
      .prepare("INSERT INTO hub_usage (day, key, count) VALUES (?1, 'exceptions', ?2) ON CONFLICT(day, key) DO UPDATE SET count = count + excluded.count")
      .bind(day, admitted.size),
  ]);
  return stmts.map((_, i) => {
    const row = out[i]?.results[0];
    if (!row) throw new Error("exception batch returned fewer results than statements");
    return issueTouchFromRow(project.id, row);
  });
}
