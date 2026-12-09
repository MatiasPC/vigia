import { Hono } from "hono";
import type { AppEnv } from "../env";
import { requireAgent } from "../http/auth";
import { parseBody } from "../http/body";
import { ApiError } from "../http/errors";
import { WebhookCreate } from "../schemas";
import { createWebhook, deleteWebhook, getWebhookRow, listDeliveries, listWebhooks, sendTestDelivery } from "../services/webhooks";

export const webhookRoutes = new Hono<AppEnv>();
webhookRoutes.use("*", requireAgent);
// Webhooks are the hub owner's configuration: the read token (GET only) gets none of it either.
webhookRoutes.use("*", async (c, next) => {
  if (c.get("agentScope") !== "admin") {
    throw new ApiError(403, "read_only_token", "Webhooks are admin-only: the read-only agent token (vgr_...) cannot read or change them.", {
      hint: "Ask the human to use AGENT_TOKEN.",
    });
  }
  await next();
});

webhookRoutes.post("/", async (c) => {
  const input = await parseBody(c, WebhookCreate, { example: `Example: {"url":"https://hooks.example.com/vigia"}` });
  return c.json(await createWebhook(c.env.DB, input), 201);
});

webhookRoutes.get("/", async (c) => c.json({ webhooks: await listWebhooks(c.env.DB) }));

webhookRoutes.delete("/:id", async (c) => {
  await deleteWebhook(c.env.DB, c.req.param("id"));
  return c.json({ deleted: true, id: c.req.param("id") });
});

webhookRoutes.post("/:id/test", async (c) => {
  const hook = await getWebhookRow(c.env.DB, c.req.param("id"));
  const { status, http_status } = await sendTestDelivery(c.env.DB, hook);
  return c.json({ status, http_status });
});

webhookRoutes.get("/:id/deliveries", async (c) => {
  const limit = Number(c.req.query("limit") ?? 20);
  return c.json({ deliveries: await listDeliveries(c.env.DB, c.req.param("id"), limit) });
});
