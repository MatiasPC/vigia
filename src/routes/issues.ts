import type { z } from "zod";
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { requireAgent, requireTriage } from "../http/auth";
import { parseBody } from "../http/body";
import { fromZod } from "../http/errors";
import { withNotice } from "../lib/notice";
import { IssueStatusUpdate, IssuesQuery, TriageCreate } from "../schemas";
import { getIssue, listIssues, updateIssueStatus } from "../services/issues";
import { recordTriage } from "../services/triage";

export const issueRoutes = new Hono<AppEnv>();

function parseQuery<S extends z.ZodType>(schema: S, query: Record<string, string>): z.infer<S> {
  const parsed = schema.safeParse(query);
  if (!parsed.success) throw fromZod(parsed.error);
  return parsed.data;
}

issueRoutes.get("/", requireAgent, async (c) => c.json(withNotice(await listIssues(c.env.DB, parseQuery(IssuesQuery, c.req.query())))));

issueRoutes.get("/:id", requireAgent, async (c) => c.json(withNotice(await getIssue(c.env.DB, c.req.param("id")))));

issueRoutes.patch("/:id", requireAgent, async (c) => {
  const input = await parseBody(c, IssueStatusUpdate, { example: `{"status":"resolved","reason":"integration check"}` });
  return c.json(withNotice(await updateIssueStatus(c.env.DB, c.req.param("id"), input, new Date().toISOString())));
});

issueRoutes.post("/:id/triage", requireTriage, async (c) => {
  const input = await parseBody(c, TriageCreate, { example: `{"verdict":"real","summary":"Checkout fails for every user"}` });
  return c.json(withNotice(await recordTriage(c.env.DB, c.req.param("id"), input)), 201);
});
