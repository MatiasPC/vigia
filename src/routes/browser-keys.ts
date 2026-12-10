import { Hono } from "hono";
import type { AppEnv } from "../env";
import { requireAgent } from "../http/auth";
import { parseBody } from "../http/body";
import { ApiError } from "../http/errors";
import { BrowserKeyCreate } from "../schemas";
import { createBrowserKey, listBrowserKeys, revokeBrowserKey } from "../services/browser-keys";

export const browserKeyRoutes = new Hono<AppEnv>();
browserKeyRoutes.use("*", requireAgent);
// Keys are the hub owner's configuration: the read token (GET only) gets none of it either.
browserKeyRoutes.use("*", async (c, next) => {
  if (c.get("agentScope") !== "admin") {
    throw new ApiError(403, "read_only_token", "Browser keys are admin-only: the read-only agent token (vgr_...) cannot read or change them.", {
      hint: "Ask the human to use AGENT_TOKEN.",
    });
  }
  await next();
});

// The slug comes from the mount path (index.ts), which this sub-app cannot see in its types.
const slugOf = (params: Record<string, string | undefined>): string => params.slug ?? "";

browserKeyRoutes.post("/", async (c) => {
  const input = await parseBody(c, BrowserKeyCreate, { example: `Example: {"allowed_origins":["https://shop.example.com"]}` });
  return c.json(await createBrowserKey(c.env.DB, slugOf(c.req.param()), input), 201);
});

browserKeyRoutes.get("/", async (c) => c.json({ browser_keys: await listBrowserKeys(c.env.DB, slugOf(c.req.param())) }));

browserKeyRoutes.delete("/:id", async (c) => {
  await revokeBrowserKey(c.env.DB, slugOf(c.req.param()), c.req.param("id"));
  return c.json({ revoked: true, id: c.req.param("id") });
});
