import { Hono, type Context } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../env";
import { requireAgent } from "../http/auth";
import { ApiError, fromZod } from "../http/errors";
import { ComponentKey, ComponentsUpsert, ProjectCreate, ProjectPatch, TokenCreate } from "../schemas";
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

type Ctx = Context<AppEnv>;

async function parseBody<S extends z.ZodType>(c: Ctx, schema: S, opts: { optional?: boolean } = {}): Promise<z.infer<S>> {
  const text = await c.req.text();
  let json: unknown = {};
  if (text.trim() === "") {
    if (!opts.optional) throw new ApiError(400, "invalid_json", "Send a JSON body with Content-Type: application/json.");
  } else {
    try {
      json = JSON.parse(text);
    } catch {
      throw new ApiError(400, "invalid_json", "The request body is not valid JSON.", { hint: `Example: {"slug":"adp","name":"ADP CRM"}` });
    }
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw fromZod(parsed.error);
  return parsed.data;
}

export const projectRoutes = new Hono<AppEnv>();
projectRoutes.use("*", requireAgent);

projectRoutes.post("/", async (c) => {
  const input = await parseBody(c, ProjectCreate);
  return c.json(await createProject(c.env.DB, input), 201);
});

projectRoutes.get("/", async (c) => c.json({ projects: await listProjects(c.env.DB) }));

projectRoutes.get("/:slug", async (c) => c.json(await getProject(c.env.DB, c.req.param("slug"))));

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
  return c.json({ components: await listComponents(c.env.DB, project.id) });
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
