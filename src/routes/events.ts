import type { z } from "zod";
import { Hono } from "hono";
import { MAX_BODY_BYTES } from "../config";
import type { AppEnv } from "../env";
import { requireAgent, requireIngest } from "../http/auth";
import { readJson } from "../http/body";
import { fromZod } from "../http/errors";
import { withNotice } from "../lib/notice";
import { EventsQuery, GroupsQuery } from "../schemas";
import type { PendingAlert } from "../services/alerts";
import { getEvent, listEvents } from "../services/events";
import { listGroups } from "../services/groups";
import { hubDailyEvents } from "../services/hub-budget";
import { ingestEvents } from "../services/ingest";
import { notify } from "../services/notify";
import { baseUrl } from "./public";

export const eventRoutes = new Hono<AppEnv>();

eventRoutes.post("/", requireIngest, async (c) => {
  const body = await readJson(c, {
    maxBytes: MAX_BODY_BYTES,
    example: `Example: {"service":"web","component":"home","type":"error","message":"Something failed"}`,
  });
  const alerts: PendingAlert[] = [];
  const opts = { hubBudget: hubDailyEvents(c.env), onAlerts: (raised: PendingAlert[]) => alerts.push(...raised) };
  try {
    return c.json(await ingestEvents(c.env.DB, c.get("project"), c.get("tokenId"), body, new Date(), opts), 202);
  } finally {
    // Refusals (429) raise alerts too. notify never throws; it runs after the response.
    if (alerts.length > 0) c.executionCtx.waitUntil(notify(c.env, alerts, { hubUrl: baseUrl(c) }));
  }
});

function parseQuery<S extends z.ZodType>(schema: S, query: Record<string, string>): z.infer<S> {
  const parsed = schema.safeParse(query);
  if (!parsed.success) throw fromZod(parsed.error);
  return parsed.data;
}

eventRoutes.get("/", requireAgent, async (c) => c.json(withNotice(await listEvents(c.env.DB, parseQuery(EventsQuery, c.req.query())))));

// Registered before "/:id" so "groups" is not read as an event id.
eventRoutes.get("/groups", requireAgent, async (c) => c.json(withNotice(await listGroups(c.env.DB, parseQuery(GroupsQuery, c.req.query())))));

eventRoutes.get("/:id", requireAgent, async (c) => c.json(withNotice(await getEvent(c.env.DB, c.req.param("id")))));
