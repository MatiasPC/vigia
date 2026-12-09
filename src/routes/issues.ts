import type { z } from "zod";
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { requireAgent } from "../http/auth";
import { fromZod } from "../http/errors";
import { withNotice } from "../lib/notice";
import { IssuesQuery } from "../schemas";
import { getIssue, listIssues } from "../services/issues";

export const issueRoutes = new Hono<AppEnv>();

function parseQuery<S extends z.ZodType>(schema: S, query: Record<string, string>): z.infer<S> {
  const parsed = schema.safeParse(query);
  if (!parsed.success) throw fromZod(parsed.error);
  return parsed.data;
}

issueRoutes.get("/", requireAgent, async (c) => c.json(withNotice(await listIssues(c.env.DB, parseQuery(IssuesQuery, c.req.query())))));

issueRoutes.get("/:id", requireAgent, async (c) => c.json(withNotice(await getIssue(c.env.DB, c.req.param("id")))));
