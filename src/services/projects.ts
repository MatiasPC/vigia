import type { z } from "zod";
import type { ProjectRow } from "../env";
import { ApiError, clip } from "../http/errors";
import { generateIngestToken, newId, sha256Hex } from "../lib/tokens";
import type { ProjectCreate, ProjectPatch } from "../schemas";
import { listComponents, type ComponentView } from "./components";

export type ProjectView = Omit<ProjectRow, "id">;

export interface TokenView {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface IssuedToken {
  id: string;
  label: string;
  token: string;
}

const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

function view(row: ProjectRow): ProjectView {
  const { id: _id, ...rest } = row;
  return rest;
}

export async function requireProjectRow(db: D1Database, slug: string): Promise<ProjectRow> {
  const row = await db.prepare("SELECT * FROM projects WHERE slug = ?").bind(slug).first<ProjectRow>();
  if (!row) {
    throw new ApiError(404, "project_not_found", `No project with slug '${clip(slug)}'.`, { hint: "GET /api/v1/projects lists existing slugs" });
  }
  return row;
}

/** The project row with this id, or null (a browser key's project: services/browser-keys.ts). */
export async function findProjectById(db: D1Database, id: string): Promise<ProjectRow | null> {
  return (await db.prepare("SELECT * FROM projects WHERE id = ?").bind(id).first<ProjectRow>()) ?? null;
}

function insertToken(db: D1Database, projectId: string, id: string, label: string, hash: string, now: string) {
  return db
    .prepare("INSERT INTO ingest_tokens (id, project_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, projectId, hash, label, now);
}

export async function createProject(db: D1Database, input: z.infer<typeof ProjectCreate>) {
  const conflict = () =>
    new ApiError(409, "project_exists", `A project with slug '${clip(input.slug)}' already exists.`, {
      field: "slug",
      hint: "POST /api/v1/projects/<slug>/tokens issues a new ingest token",
    });
  if (await db.prepare("SELECT 1 FROM projects WHERE slug = ?").bind(input.slug).first()) throw conflict();

  const now = new Date().toISOString();
  const projectId = newId("prj");
  const tokenId = newId("tok");
  const token = generateIngestToken();
  try {
    await db.batch([
      db
        .prepare("INSERT INTO projects (id, slug, name, description, url, repo_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(projectId, input.slug, input.name, input.description ?? null, input.url ?? null, input.repo_url ?? null, now, now),
      insertToken(db, projectId, tokenId, "local", await sha256Hex(token), now),
    ]);
  } catch (e) {
    if (e instanceof Error && /UNIQUE/i.test(e.message)) throw conflict(); // lost a race
    throw e;
  }
  return {
    project: view(await requireProjectRow(db, input.slug)),
    ingest_token: { id: tokenId, label: "local", token },
    hint: "Store this token now; it is shown only once. Save it as VIGIA_INGEST_TOKEN in the app's server-side env only (never in client code or NEXT_PUBLIC_*).",
  };
}

export async function listProjects(db: D1Database): Promise<(ProjectView & { components_count: number; last_event_at: string | null })[]> {
  const { results } = await db
    .prepare(
      `SELECT p.*,
         (SELECT COUNT(*) FROM components c WHERE c.project_id = p.id) AS components_count,
         (SELECT MAX(e.occurred_at) FROM events e WHERE e.project_id = p.id) AS last_event_at
       FROM projects p ORDER BY p.slug`,
    )
    .all<ProjectRow & { components_count: number; last_event_at: string | null }>();
  return results.map(({ id: _id, ...rest }) => rest);
}

export async function getProject(
  db: D1Database,
  slug: string,
): Promise<{ project: ProjectView; components: ComponentView[]; tokens: TokenView[] }> {
  const row = await requireProjectRow(db, slug);
  const [components, tokens] = await Promise.all([
    listComponents(db, row.id),
    db
      .prepare("SELECT id, label, created_at, last_used_at, revoked_at FROM ingest_tokens WHERE project_id = ? ORDER BY created_at, id")
      .bind(row.id)
      .all<TokenView>(),
  ]);
  return { project: view(row), components, tokens: tokens.results };
}

export async function updateProject(db: D1Database, slug: string, patch: z.infer<typeof ProjectPatch>): Promise<ProjectView> {
  const row = await requireProjectRow(db, slug);
  const keys = (["name", "description", "url", "repo_url"] as const).filter((k) => patch[k] !== undefined);
  if (keys.length === 0) return view(row);
  const sets = [...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ");
  const values = [...keys.map((k) => patch[k] ?? null), new Date().toISOString()];
  await db.prepare(`UPDATE projects SET ${sets} WHERE id = ?`).bind(...values, row.id).run();
  return view(await requireProjectRow(db, slug));
}

export async function createToken(db: D1Database, slug: string, label: string): Promise<IssuedToken> {
  const row = await requireProjectRow(db, slug);
  const id = newId("tok");
  const token = generateIngestToken();
  await insertToken(db, row.id, id, label, await sha256Hex(token), new Date().toISOString()).run();
  return { id, label, token };
}

export async function revokeToken(db: D1Database, slug: string, tokenId: string): Promise<void> {
  const row = await requireProjectRow(db, slug);
  const res = await db
    .prepare("UPDATE ingest_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND project_id = ?")
    .bind(new Date().toISOString(), tokenId, row.id)
    .run();
  if (res.meta.changes === 0) {
    throw new ApiError(404, "token_not_found", `No token '${clip(tokenId)}' in project '${clip(slug)}'.`, {
      hint: `GET /api/v1/projects/${clip(slug)} lists its token ids`,
    });
  }
}

export interface ProjectWithToken {
  project: ProjectRow;
  tokenId: string;
}

export async function findProjectByIngestToken(db: D1Database, token: string): Promise<ProjectWithToken | null> {
  const row = await db
    .prepare(
      `SELECT p.*, t.id AS token_id, t.last_used_at AS token_last_used
       FROM ingest_tokens t JOIN projects p ON p.id = t.project_id
       WHERE t.token_hash = ? AND t.revoked_at IS NULL`,
    )
    .bind(await sha256Hex(token))
    .first<ProjectRow & { token_id: string; token_last_used: string | null }>();
  if (!row) return null;
  const { token_id, token_last_used, ...project } = row;
  const nowMs = Date.now();
  if (!token_last_used || nowMs - Date.parse(token_last_used) >= TOUCH_INTERVAL_MS) {
    try {
      await db.prepare("UPDATE ingest_tokens SET last_used_at = ? WHERE id = ?").bind(new Date(nowMs).toISOString(), token_id).run();
    } catch (e) {
      console.error("token_touch_failed", e); // best-effort bookkeeping; never fail the request
    }
  }
  return { project, tokenId: token_id };
}
