import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { STORED_BYTES_PER_PROJECT_PER_DAY } from "../src/config";
import type { ProjectRow } from "../src/env";
import type { IssueTouch, PendingAlert } from "../src/services/alerts";
import { ingestEvents } from "../src/services/ingest";
import { dayRowKey } from "../src/services/ratelimit";
import { AGENT_TOKEN, api, resetDb } from "./helpers";

const ev = (message: string, extra: Record<string, unknown> = {}) => ({ service: "bot", component: "send", type: "error", message, ...extra });

describe("issue touches, new-issue caps, title and sample bounds", () => {
  let project: ProjectRow;
  beforeEach(async () => {
    await resetDb();
    await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, body: { slug: "shop", name: "shop" } });
    project = (await env.DB.prepare("SELECT * FROM projects WHERE slug = 'shop'").first<ProjectRow>())!;
  });

  async function ingest(events: unknown[]): Promise<IssueTouch[]> {
    const touches: IssueTouch[] = [];
    await ingestEvents(env.DB, project, "t", events, new Date(), {
      onAlerts: (alerts: PendingAlert[]) => {
        for (const a of alerts) if (a.kind === "issue") touches.push(a.touch);
      },
    });
    return touches;
  }

  async function padIssues(count: number, source: "server" | "browser", prefix: string) {
    const createdAt = new Date().toISOString();
    for (let i = 0; i < count; i++) {
      await env.DB.prepare(
        `INSERT INTO issues (id, project_id, fingerprint, service, component, type, title, severity_rank, source,
           first_seen, last_seen, event_count, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'pad', 'pad', 'error', 'pad', 3, ?4, ?5, ?5, 1, ?5, ?5)`,
      )
        .bind(`iss_${prefix}${i}`, project.id, `${prefix}-fp-${i}`, source, createdAt)
        .run();
    }
  }

  it("reports a new issue once, then as existing", async () => {
    const [first] = await ingest([ev("kaput")]);
    expect(first).toMatchObject({ isNew: true, isEscalated: false, eventCount: 1, projectId: project.id, source: "server", service: "bot", component: "send", severity: "error", title: "kaput" });
    const [second] = await ingest([ev("kaput")]);
    expect(second).toMatchObject({ isNew: false, eventCount: 2, issueId: first!.issueId, fingerprint: first!.fingerprint });
  });

  it("escalates only once when concurrent ingests raise an issue to critical", async () => {
    await ingest([ev("rising", { severity: "warning" })]);
    const results = await Promise.all([
      ingest([ev("rising", { severity: "critical" })]),
      ingest([ev("rising", { severity: "critical" })]),
    ]);
    expect(results.flat().filter((t) => t.isEscalated)).toHaveLength(1);
    expect((await env.DB.prepare("SELECT severity_rank FROM issues WHERE title='rising'").first<{ severity_rank: number }>())!.severity_rank).toBe(4);
  });

  it("uses the maximum severity within a batch and does not escalate ignored issues", async () => {
    const [created] = await ingest([ev("batched", { severity: "warning" }), ev("batched", { severity: "critical" })]);
    expect(created).toMatchObject({ isNew: true, isEscalated: false, severity: "critical", eventCount: 2 });
    await ingest([ev("muted", { severity: "warning" })]);
    await env.DB.prepare("UPDATE issues SET status='ignored' WHERE title='muted'").run();
    const [ignored] = await ingest([ev("muted", { severity: "critical" })]);
    expect(ignored).toMatchObject({ isEscalated: false });
  });

  it("does not treat a repeated or lower severity as another escalation", async () => {
    await ingest([ev("levels", { severity: "warning" })]);
    const [up] = await ingest([ev("levels", { severity: "error" })]);
    const [same] = await ingest([ev("levels", { severity: "error" })]);
    const [lower] = await ingest([ev("levels", { severity: "warning" })]);
    expect(up.isEscalated).toBe(true);
    expect(same.isEscalated).toBe(false);
    expect(lower.isEscalated).toBe(false);
  });

  it("a batch with two fingerprints reports two touches in order", async () => {
    const touches = await ingest([ev("first problem"), ev("second problem"), ev("first problem")]);
    expect(touches.map((t) => [t.title, t.eventCount, t.isNew])).toEqual([
      ["first problem", 2, true],
      ["second problem", 1, true],
    ]);
  });

  it("caps new server issues at 100 per project per day; the rest go to one overflow issue", async () => {
    await ingest([ev("known")]);
    await padIssues(99, "server", "srv");
    await ingest([ev("brand new")]);
    await ingest([ev("another new")]);
    const overflow = (await env.DB.prepare("SELECT * FROM issues WHERE component='issue-overflow'").all<any>()).results;
    expect(overflow).toHaveLength(1);
    expect(overflow[0]).toMatchObject({ title: "Too many new issues today", service: "vigia", source: "server", event_count: 2 });
    expect(await env.DB.prepare("SELECT 1 FROM issues WHERE title='brand new'").first()).toBeNull();
    // a known fingerprint is unaffected
    const [again] = await ingest([ev("known")]);
    expect(again).toMatchObject({ isNew: false, eventCount: 2, title: "known" });
  });

  it("browser and server caps are independent", async () => {
    await padIssues(30, "browser", "brw");
    const [t] = await ingest([ev("server one")]);
    expect(t).toMatchObject({ isNew: true, title: "server one" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM issues WHERE component='issue-overflow' OR component='browser-overflow'").first<{ n: number }>())!.n).toBe(0);
  });

  it("cuts the title to 300 chars", async () => {
    await ingest([ev("x".repeat(1000))]);
    const row = (await env.DB.prepare("SELECT length(title) AS n FROM issues").first<{ n: number }>())!;
    expect(row.n).toBe(300);
  });

  it("does not refresh the sample once the project's stored bytes are spent", async () => {
    await ingest([ev("sampled", { metadata: { v: 1 } })]);
    const before = (await env.DB.prepare("SELECT sample FROM issues").first<{ sample: string }>())!.sample;
    await env.DB.prepare("INSERT INTO rate_limits (project_id, minute, count, stored_bytes) VALUES (?, ?, 0, ?) ON CONFLICT(project_id, minute) DO UPDATE SET stored_bytes = excluded.stored_bytes")
      .bind(project.id, dayRowKey(new Date()), STORED_BYTES_PER_PROJECT_PER_DAY)
      .run();
    await ingest([ev("sampled", { metadata: { v: 2 } })]);
    const row = (await env.DB.prepare("SELECT sample, event_count FROM issues").first<{ sample: string; event_count: number }>())!;
    expect(row.event_count).toBe(2);
    expect(row.sample).toBe(before);
  });

  it("hub-written events (test events, budget alerts) never overflow, even past the cap", async () => {
    await padIssues(100, "server", "srv");
    const touches: IssueTouch[] = [];
    await ingestEvents(env.DB, project, "t", [{ service: "vigia", component: "ingest-budget", type: "log", severity: "critical", message: "hub says hi" }], new Date(), {
      hub: true,
      onAlerts: (a) => a.forEach((x) => x.kind === "issue" && touches.push(x.touch)),
    });
    expect(touches[0]).toMatchObject({ isNew: true, title: "hub says hi", component: "ingest-budget", severity: "critical" });
    expect(await env.DB.prepare("SELECT 1 FROM issues WHERE component='issue-overflow'").first()).toBeNull();
  });
});
