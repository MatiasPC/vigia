import { Hono } from "hono";
import { MAX_BODY_BYTES } from "../config";
import type { AppEnv } from "../env";
import { requireIngest } from "../http/auth";
import { readJson } from "../http/body";
import { ingestEvents } from "../services/ingest";

export const eventRoutes = new Hono<AppEnv>();

eventRoutes.post("/", requireIngest, async (c) => {
  const body = await readJson(c, {
    maxBytes: MAX_BODY_BYTES,
    example: `Example: {"service":"web","component":"home","type":"error","message":"Something failed"}`,
  });
  return c.json(await ingestEvents(c.env.DB, c.get("project"), c.get("tokenId"), body), 202);
});
