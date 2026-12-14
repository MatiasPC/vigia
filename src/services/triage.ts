import { NOISE_IGNORE_DAYS } from "../config";
import { severityRank } from "../lib/severity";
import { newId } from "../lib/tokens";
import type { TriageCreateInput } from "../schemas";
import { getIssue, type IssueContext } from "./issues";

/**
 * A noise verdict ignores only an open issue, and never a critical one, an outage or one of the hub's own: the agent
 * reads text written by strangers, so a fooled verdict must not be able to hide those.
 */
const SILENCE_SQL = `UPDATE issues SET status = 'ignored', ignored_reason = ?2, ignored_until = ?3, updated_at = ?4
  WHERE id = ?1 AND status = 'open' AND severity_rank < ${severityRank("critical")} AND service NOT IN ('uptime', 'vigia')`;

// Right after SILENCE_SQL in its batch: changes() says whether it silenced the issue.
const INSERT_SQL = `INSERT INTO issue_triage (id, issue_id, verdict, summary, cause, next_step, session_url, ignored_until, created_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, CASE WHEN ?3 = 'noise' AND changes() > 0 THEN ?8 END, ?9`;

/** Records one verdict (and, for noise, silences the issue) and returns the issue as getIssue does. */
export async function recordTriage(db: D1Database, id: string, t: TriageCreateInput, now: Date = new Date()): Promise<IssueContext> {
  await getIssue(db, id, now); // unknown id: 404
  const nowIso = now.toISOString();
  const until = new Date(now.getTime() + NOISE_IGNORE_DAYS * 86_400_000).toISOString();
  const insert = db
    .prepare(INSERT_SQL)
    .bind(newId("tri"), id, t.verdict, t.summary, t.cause ?? null, t.next_step ?? null, t.session_url ?? null, until, nowIso);
  await db.batch(t.verdict === "noise" ? [db.prepare(SILENCE_SQL).bind(id, t.summary.slice(0, 300), until, nowIso), insert] : [insert]);
  return getIssue(db, id, now);
}
