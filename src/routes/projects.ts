import { Hono } from "hono";
import type { AppEnv } from "../env";
import { requireAgent } from "../http/auth";
import { parseBody } from "../http/body";
import { fromZod } from "../http/errors";
import { withNotice } from "../lib/notice";
import { ComponentKey, ComponentsUpsert, ProjectCreate, ProjectPatch, TokenCreate } from "../schemas";
import { sendTestEvent } from "../services/events";
import { hubDailyEvents } from "../services/hub-budget";
import { deleteComponent, listComponents, upsertComponents } from "../services/components";
import {
  createProject,
  createToken,
  getProject,
  listProjects,
  requireProjectRow,
  revokeToken,
  updateProject,
} from "../services/projects";

export const projectRoutes = new Hono<AppEnv>();
projectRoutes.use("*", requireAgent);

projectRoutes.post("/", async (c) => {
  const input = await parseBody(c, ProjectCreate);
  return c.json(await createProject(c.env.DB, input), 201);
});

projectRoutes.get("/", async (c) => c.json(withNotice({ projects: await listProjects(c.env.DB) })));

projectRoutes.get("/:slug", async (c) => c.json(withNotice(await getProject(c.env.DB, c.req.param("slug")))));

projectRoutes.patch("/:slug", async (c) => {
  const patch = await parseBody(c, ProjectPatch);
  return c.json({ project: await updateProject(c.env.DB, c.req.param("slug"), patch) });
});

projectRoutes.post("/:slug/tokens", async (c) => {
  const { label } = await parseBody(c, TokenCreate, { optional: true });
  return c.json(await createToken(c.env.DB, c.req.param("slug"), label), 201);
});

projectRoutes.delete("/:slug/tokens/:id", async (c) => {
  await revokeToken(c.env.DB, c.req.param("slug"), c.req.param("id"));
  return c.json({ revoked: true, id: c.req.param("id") });
});

projectRoutes.get("/:slug/components", async (c) => {
  const project = await requireProjectRow(c.env.DB, c.req.param("slug"));
  return c.json(withNotice({ components: await listComponents(c.env.DB, project.id) }));
});

projectRoutes.put("/:slug/components", async (c) => {
  const { components } = await parseBody(c, ComponentsUpsert);
  return c.json({ components: await upsertComponents(c.env.DB, c.req.param("slug"), components) });
});

projectRoutes.delete("/:slug/components", async (c) => {
  const parsed = ComponentKey.safeParse({ service: c.req.query("service"), component: c.req.query("component") });
  if (!parsed.success) throw fromZod(parsed.error);
  await deleteComponent(c.env.DB, c.req.param("slug"), parsed.data.service, parsed.data.component);
  return c.json({ deleted: true });
});

projectRoutes.post("/:slug/test-event", async (c) => {
  const project = await requireProjectRow(c.env.DB, c.req.param("slug"));
  return c.json(await sendTestEvent(c.env.DB, project, { hubBudget: hubDailyEvents(c.env) }), 201);
});
