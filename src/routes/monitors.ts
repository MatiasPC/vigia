import { Hono } from "hono";
import type { AppEnv } from "../env";
import { requireAgent } from "../http/auth";
import { parseBody } from "../http/body";
import { fromZod } from "../http/errors";
import { withNotice } from "../lib/notice";
import { MonitorInput, monitorName } from "../schemas";
import { deleteMonitor, listMonitors, upsertMonitor } from "../services/monitors";

export const monitorRoutes = new Hono<AppEnv>();
monitorRoutes.use("*", requireAgent);

// The slug comes from the mount path (index.ts), which this sub-app cannot see in its types.
const slugOf = (params: Record<string, string | undefined>): string => params.slug ?? "";

function nameParam(raw: string): string {
  const parsed = monitorName.safeParse(raw);
  if (!parsed.success) throw fromZod(parsed.error, "name");
  return parsed.data;
}

monitorRoutes.get("/", async (c) => c.json(withNotice({ monitors: await listMonitors(c.env.DB, slugOf(c.req.param())) })));

monitorRoutes.put("/:name", async (c) => {
  const name = nameParam(c.req.param("name"));
  const input = await parseBody(c, MonitorInput, { example: `Example: {"url":"https://shop.example.com/health","interval_minutes":5}` });
  const { monitor, created } = await upsertMonitor(c.env.DB, slugOf(c.req.param()), name, input);
  return c.json({ monitor, created }, created ? 201 : 200);
});

monitorRoutes.delete("/:name", async (c) => {
  const name = nameParam(c.req.param("name"));
  await deleteMonitor(c.env.DB, slugOf(c.req.param()), name);
  return c.json({ deleted: true, name });
});
