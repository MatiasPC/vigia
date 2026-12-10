import { Hono } from "hono";
import { MAX_BODY_BYTES, PURGE_AT_UTC } from "./config";
import type { AppEnv, Bindings } from "./env";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { requireMcpAgent } from "./http/auth";
import { buildMcpServer } from "./mcp/server";
import { handleError, handleNotFound, logError } from "./http/errors";
import { httpsOnly, refuseBrowserOrigin, securityHeaders } from "./http/security";
import { browserEventRoutes } from "./routes/browser-events";
import { browserKeyRoutes } from "./routes/browser-keys";
import { eventRoutes } from "./routes/events";
import { issueRoutes } from "./routes/issues";
import { monitorRoutes } from "./routes/monitors";
import { projectRoutes } from "./routes/projects";
import { usageRoutes } from "./routes/usage";
import { webhookRoutes } from "./routes/webhooks";
import { baseUrl, publicRoutes } from "./routes/public";
import { runMonitorPass } from "./services/monitor-runner";
import { PURGE_STEPS, purgeChunkBudget, purgeExpired } from "./services/retention";

const app = new Hono<AppEnv>();

// Registered before every route: headers wrap all responses, and the scheme check runs before any auth or body read.
app.use("*", securityHeaders);
app.use("*", httpsOnly);

app.route("/", publicRoutes);
// Public and anonymous (a browser key in the body, checked against the Origin): mounted before the auth-guarded routes.
app.route("/api/v1/browser-events", browserEventRoutes);
app.route("/api/v1/projects/:slug/monitors", monitorRoutes);
app.route("/api/v1/projects/:slug/browser-keys", browserKeyRoutes);
app.route("/api/v1/projects", projectRoutes);
app.route("/api/v1/events", eventRoutes);
app.route("/api/v1/issues", issueRoutes);
app.route("/api/v1/webhooks", webhookRoutes);
app.route("/api/v1/usage", usageRoutes);
app.all("/mcp", refuseBrowserOrigin, requireMcpAgent, (c) => {
  const base = baseUrl(c);
  const scope = c.get("agentScope");
  // The SDK reads the body itself, streamed and cancelled past this bound (413), like readBodyText.
  return createMcpHandler(() => buildMcpServer(c.env, base, scope), { responseMode: "auto", maxRequestBodySize: MAX_BODY_BYTES }).fetch(
    c.req.raw,
  );
});
app.onError(handleError);
app.notFound(handleNotFound);

/**
 * The daily purge, run by the PURGE_AT_UTC invocation of the per-minute Cron Trigger after the monitor pass: deletes
 * expired rows in at most `maxChunks` bounded chunks and logs one line with the run's rows written and each step's
 * deleted count and done flag.
 */
async function dailyPurge(db: D1Database, now: Date, maxChunks: number): Promise<void> {
  try {
    console.log("purge", JSON.stringify(await purgeExpired(db, now, PURGE_STEPS, { maxChunks })));
  } catch (err) {
    logError("purge_failed", err);
    throw err; // the invocation shows as failed; what is left is deleted by the next run
  }
}

/**
 * One cron invocation: the monitor pass, then at PURGE_AT_UTC the purge with the D1 queries the pass left (the
 * invocation's limit is shared; the pass goes first so no alert is lost to it). The purge is skipped when too few
 * queries are left, or when the pass failed (its count is unknown); the next day's run catches up. Without
 * PUBLIC_URL the alerts link to https://vigia.invalid (a cron invocation has no request URL to fall back on).
 */
async function cron(env: Bindings, now: Date): Promise<void> {
  let passQueries: number | null = null;
  try {
    passQueries = (await runMonitorPass(env, now, { hubUrl: env.PUBLIC_URL?.replace(/\/+$/, "") || "https://vigia.invalid" })).queries;
  } catch (err) {
    logError("monitor_pass_failed", err);
  }
  if (now.toISOString().slice(11, 16) !== PURGE_AT_UTC) return;
  const maxChunks = passQueries === null ? null : purgeChunkBudget(passQueries);
  if (maxChunks === null) {
    console.warn("purge_skipped", JSON.stringify({ pass_queries: passQueries }));
    return;
  }
  await dailyPurge(env.DB, now, maxChunks);
}

export default {
  fetch: app.fetch,
  /** The per-minute Cron Trigger (wrangler.jsonc `triggers.crons`): the monitor pass, plus the purge at PURGE_AT_UTC. */
  scheduled(controller, env, ctx) {
    ctx.waitUntil(cron(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Bindings>;
