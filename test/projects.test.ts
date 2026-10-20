import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureComponentStmts, listComponents } from "../src/services/components";
import { findProjectByIngestToken, requireProjectRow } from "../src/services/projects";
import { sha256Hex } from "../src/lib/tokens";
import { AGENT_TOKEN, api } from "./helpers";

const agent = (path: string, method = "GET", body?: unknown) => api(path, { method, token: AGENT_TOKEN, body });
const mk = (slug = "adp") => agent("/api/v1/projects", "POST", { slug, name: "ADP CRM", url: "https://adp-crm.vercel.app" });

describe("projects", () => {
  beforeEach(async () => {
    await env.DB.batch(["ingest_tokens", "components", "events", "projects"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  });

  it("creates a project and returns the local token once", async () => {
    const r = await mk();
    expect(r.status).toBe(201);
    const b = (await r.json()) as any;
    expect(b.ingest_token).toMatchObject({ label: "local", token: expect.stringMatching(/^vgi_/) });
    expect(b.hint).toContain("VIGIA_INGEST_TOKEN");
    expect(b.project).not.toHaveProperty("id");
    const stored = await env.DB.prepare("SELECT token_hash FROM ingest_tokens").first<{ token_hash: string }>();
    expect(stored!.token_hash).toBe(await sha256Hex(b.ingest_token.token));
    const again = await (await agent("/api/v1/projects/adp")).json();
    expect(JSON.stringify(again)).not.toContain(b.ingest_token.token);
    expect(JSON.stringify(again)).not.toContain(stored!.token_hash);
  });

  it("rejects bad slugs with an example", async () => {
    const r = await agent("/api/v1/projects", "POST", { slug: "ADP CRM", name: "x" });
    expect(r.status).toBe(422);
    const e = ((await r.json()) as any).error;
    expect(e.code).toBe("invalid_field");
    expect(e.field).toBe("slug");
    expect(e.message).toContain("turnos-medicos");
  });

  it("rejects malformed JSON", async () => {
    const r = await api("/api/v1/projects", { method: "POST", token: AGENT_TOKEN, rawBody: "{nope", headers: { "content-type": "application/json" } });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error.code).toBe("invalid_json");
  });

  it("duplicate slug -> 409 project_exists with a token hint", async () => {
    await mk();
    const r = await mk();
    expect(r.status).toBe(409);
    const e = ((await r.json()) as any).error;
    expect(e.code).toBe("project_exists");
    expect(e.hint).toBe("POST /api/v1/projects/<slug>/tokens issues a new ingest token");
  });

  it("unknown project -> 404 project_not_found", async () => {
    const r = await agent("/api/v1/projects/nope");
    expect(r.status).toBe(404);
    const e = ((await r.json()) as any).error;
    expect(e.code).toBe("project_not_found");
    expect(e.hint).toBe("GET /api/v1/projects lists existing slugs");
  });

  it("patches a project", async () => {
    await mk();
    const r = await agent("/api/v1/projects/adp", "PATCH", { name: "ADP", description: "CRM", repo_url: null });
    expect(r.status).toBe(200);
    const b = (await r.json()) as any;
    expect(b.project).toMatchObject({ slug: "adp", name: "ADP", description: "CRM", repo_url: null });
    expect(b.project).not.toHaveProperty("id");
    const bad = await agent("/api/v1/projects/adp", "PATCH", { slug: "other" });
    expect(bad.status).toBe(200); // unknown keys ignored, slug is immutable
    expect(((await (await agent("/api/v1/projects/adp")).json()) as any).project.slug).toBe("adp");
  });

  it("upserts the catalog and marks it documented", async () => {
    await mk();
    const put = await agent("/api/v1/projects/adp/components", "PUT", {
      components: [
        { service: "web", component: "client:/leads/:id", description: "Lead detail page", paths: ["src/app/leads/[id]"] },
        { service: "api", component: "auth", description: "Login flow" },
      ],
    });
    expect(put.status).toBe(200);
    const r = await agent("/api/v1/projects/adp/components");
    const { components } = (await r.json()) as any;
    expect(components).toHaveLength(2);
    expect(components[0]).toMatchObject({ service: "api", component: "auth", documented: true, paths: [] });
    expect(components[1]).toMatchObject({ service: "web", component: "client:/leads/:id", documented: true, paths: ["src/app/leads/[id]"], description: "Lead detail page" });
    // overwrite
    await agent("/api/v1/projects/adp/components", "PUT", { components: [{ service: "api", component: "auth", description: "New", paths: ["a"] }] });
    const after = ((await (await agent("/api/v1/projects/adp/components")).json()) as any).components;
    expect(after[0]).toMatchObject({ description: "New", paths: ["a"] });
    expect(after).toHaveLength(2);
  });

  it("lowercases service/component and rejects invalid ones", async () => {
    await mk();
    const ok = await agent("/api/v1/projects/adp/components", "PUT", { components: [{ service: " Bot ", component: "Webhook", description: "d" }] });
    expect(ok.status).toBe(200);
    const { components } = (await (await agent("/api/v1/projects/adp/components")).json()) as any;
    expect(components[0]).toMatchObject({ service: "bot", component: "webhook" });
    const bad = await agent("/api/v1/projects/adp/components", "PUT", { components: [{ service: "web", component: "bad name!", description: "d" }] });
    expect(bad.status).toBe(422);
    const e = ((await bad.json()) as any).error;
    expect(e.field).toBe("components[0].component");
    expect(e.message).toContain("e.g.");
    const empty = await agent("/api/v1/projects/adp/components", "PUT", { components: [] });
    expect(empty.status).toBe(422);
  });

  it("deletes a component, 404 when missing", async () => {
    await mk();
    await agent("/api/v1/projects/adp/components", "PUT", { components: [{ service: "web", component: "home", description: "d" }] });
    expect((await agent("/api/v1/projects/adp/components?service=web&component=home", "DELETE")).status).toBe(200);
    const again = await agent("/api/v1/projects/adp/components?service=web&component=home", "DELETE");
    expect(again.status).toBe(404);
    expect(((await again.json()) as any).error.code).toBe("component_not_found");
    const noKey = await agent("/api/v1/projects/adp/components?service=web", "DELETE");
    expect(noKey.status).toBe(422);
    const ne = ((await noKey.json()) as any).error;
    expect(ne.field).toBe("component");
    expect(ne.message).toContain("?service=web&component=home");
  });

  it("issues and revokes extra tokens", async () => {
    await mk();
    const t = await agent("/api/v1/projects/adp/tokens", "POST", { label: "production" });
    expect(t.status).toBe(201);
    const tb = (await t.json()) as any;
    expect(tb).toMatchObject({ label: "production", token: expect.stringMatching(/^vgi_/) });
    const d = await agent(`/api/v1/projects/adp/tokens/${tb.id}`, "DELETE");
    expect(d.status).toBe(200);
    const { tokens } = (await (await agent("/api/v1/projects/adp")).json()) as any;
    const rev = tokens.find((x: any) => x.id === tb.id);
    expect(rev.revoked_at).toEqual(expect.any(String));
    expect(rev).not.toHaveProperty("token_hash");
    const missing = await agent("/api/v1/projects/adp/tokens/tok_nope", "DELETE");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as any).error.code).toBe("token_not_found");
    const noBody = await agent("/api/v1/projects/adp/tokens", "POST");
    expect(noBody.status).toBe(201);
    expect(((await noBody.json()) as any).label).toBe("default");
  });

  it("lists projects with component counts", async () => {
    await mk("adp");
    await mk("turnos-medicos");
    await agent("/api/v1/projects/adp/components", "PUT", { components: [{ service: "web", component: "home", description: "d" }] });
    const { projects } = (await (await agent("/api/v1/projects")).json()) as any;
    expect(projects).toHaveLength(2);
    const adp = projects.find((p: any) => p.slug === "adp");
    expect(adp).toMatchObject({ components_count: 1, last_event_at: null });
    expect(adp).not.toHaveProperty("id");
  });

  it("ensureComponentStmts inserts undocumented pairs and never overwrites", async () => {
    await mk();
    await agent("/api/v1/projects/adp/components", "PUT", { components: [{ service: "web", component: "home", description: "Home page", paths: ["x"] }] });
    const project = await requireProjectRow(env.DB, "adp");
    const stmts = ensureComponentStmts(env.DB, project.id, [{ service: "web", component: "home" }, { service: "api", component: "new" }], new Date().toISOString());
    await env.DB.batch(stmts);
    const list = await listComponents(env.DB, project.id);
    expect(list).toHaveLength(2);
    expect(list.find((c) => c.component === "home")).toMatchObject({ documented: true, description: "Home page", paths: ["x"] });
    expect(list.find((c) => c.component === "new")).toMatchObject({ documented: false, description: null, paths: [] });
  });

  it("rejects non-http(s) urls", async () => {
    for (const field of ["url", "repo_url"]) {
      const r = await agent("/api/v1/projects", "POST", { slug: "adp", name: "x", [field]: "javascript:alert(1)" });
      expect(r.status).toBe(422);
      const e = ((await r.json()) as any).error;
      expect(e.field).toBe(field);
      expect(e.message).toContain("http(s)");
    }
    expect((await agent("/api/v1/projects", "POST", { slug: "adp", name: "x", url: "data:text/html,hi" })).status).toBe(422);
  });

  describe("findProjectByIngestToken", () => {
    const lastUsed = async (id: string) =>
      (await env.DB.prepare("SELECT last_used_at FROM ingest_tokens WHERE id = ?").bind(id).first<{ last_used_at: string | null }>())!.last_used_at;

    it("resolves a valid token to its project and token id", async () => {
      const b = (await (await mk()).json()) as any;
      const found = await findProjectByIngestToken(env.DB, b.ingest_token.token);
      expect(found!.tokenId).toBe(b.ingest_token.id);
      expect(found!.project.slug).toBe("adp");
      expect(found!.project.id).toEqual(expect.stringMatching(/^prj_/));
    });

    it("returns null for unknown and revoked tokens", async () => {
      const b = (await (await mk()).json()) as any;
      expect(await findProjectByIngestToken(env.DB, "vgi_" + "z".repeat(43))).toBeNull();
      await agent(`/api/v1/projects/adp/tokens/${b.ingest_token.id}`, "DELETE");
      expect(await findProjectByIngestToken(env.DB, b.ingest_token.token)).toBeNull();
    });

    it("touches last_used_at at most once per hour", async () => {
      const b = (await (await mk()).json()) as any;
      const { id, token } = b.ingest_token;
      expect(await lastUsed(id)).toBeNull();
      await findProjectByIngestToken(env.DB, token);
      const first = await lastUsed(id);
      expect(first).toEqual(expect.any(String));
      await findProjectByIngestToken(env.DB, token);
      expect(await lastUsed(id)).toBe(first);
      const old = new Date(Date.now() - 2 * 3600_000).toISOString();
      await env.DB.prepare("UPDATE ingest_tokens SET last_used_at = ? WHERE id = ?").bind(old, id).run();
      await findProjectByIngestToken(env.DB, token);
      const updated = await lastUsed(id);
      expect(updated).not.toBe(old);
      expect(Date.parse(updated!)).toBeGreaterThan(Date.parse(old));
    });
  });
});
