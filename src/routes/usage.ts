import { Hono } from "hono";
import type { AppEnv } from "../env";
import { requireAgent } from "../http/auth";
import { withNotice } from "../lib/notice";
import { getUsage } from "../services/usage";

export const usageRoutes = new Hono<AppEnv>();

usageRoutes.get("/", requireAgent, async (c) => c.json(withNotice(await getUsage(c.env))));
