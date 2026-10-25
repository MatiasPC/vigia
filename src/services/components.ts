import type { z } from "zod";
import { AUTO_COMPONENTS_MAX } from "../config";
import { ApiError, clip } from "../http/errors";
import { newId } from "../lib/tokens";
import type { ComponentInput } from "../schemas";
import { requireProjectRow } from "./projects";

export interface ComponentView {
  service: string;
  component: string;
  description: string | null;
  paths: string[];
  documented: boolean;
  created_at: string;
  updated_at: string;
}

interface ComponentRow extends Omit<ComponentView, "paths" | "documented"> {
  paths: string;
  documented: number;
}

function toView(r: ComponentRow): ComponentView {
  let paths: string[] = [];
  try {
    const parsed: unknown = JSON.parse(r.paths);
    if (Array.isArray(parsed)) paths = parsed.filter((p): p is string => typeof p === "string");
  } catch {
    // corrupt value: treat as no paths
  }
  return { ...r, paths, documented: r.documented === 1 };
}

export async function listComponents(db: D1Database, projectId: string): Promise<ComponentView[]> {
  const { results } = await db
    .prepare(
      "SELECT service, component, description, paths, documented, created_at, updated_at FROM components WHERE project_id = ? ORDER BY service, component",
    )
    .bind(projectId)
    .all<ComponentRow>();
  return results.map(toView);
}

export async function upsertComponents(db: D1Database, slug: string, items: z.infer<typeof ComponentInput>[]): Promise<ComponentView[]> {
  const project = await requireProjectRow(db, slug);
  const now = new Date().toISOString();
  await db.batch(
    items.map((i) =>
      db
        .prepare(
          `INSERT INTO components (id, project_id, service, component, description, paths, documented, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(project_id, service, component) DO UPDATE SET
             description = excluded.description, paths = excluded.paths, documented = 1, updated_at = excluded.updated_at`,
        )
        .bind(newId("cmp"), project.id, i.service, i.component, i.description, JSON.stringify(i.paths ?? []), now, now),
    ),
  );
  const touched = new Set(items.map((i) => `${i.service}\u0000${i.component}`));
  return (await listComponents(db, project.id)).filter((c) => touched.has(`${c.service}\u0000${c.component}`));
}

export async function deleteComponent(db: D1Database, slug: string, service: string, component: string): Promise<void> {
  const project = await requireProjectRow(db, slug);
  const res = await db
    .prepare("DELETE FROM components WHERE project_id = ? AND service = ? AND component = ?")
    .bind(project.id, service, component)
    .run();
  if (res.meta.changes === 0) {
    throw new ApiError(404, "component_not_found", `No component '${clip(`${service}/${component}`)}' in project '${clip(slug)}'.`, {
      hint: `GET /api/v1/projects/${clip(slug)}/components lists the catalog`,
    });
  }
}

/**
 * Statements that register seen-but-undocumented pairs, undocumented and with an empty (NULL) description, while the
 * project has fewer than AUTO_COMPONENTS_MAX of them (security audit A-L11); existing rows (documented or not) are
 * left untouched. The pair lookup comes first, so a known pair never pays for the (bounded) count. Statements run in
 * order inside the ingest batch, so the cap holds exactly within a batch too.
 */
export function ensureComponentStmts(
  db: D1Database,
  projectId: string,
  pairs: { service: string; component: string }[],
  now: string,
): D1PreparedStatement[] {
  return pairs.map((p) =>
    db
      .prepare(
        `INSERT INTO components (id, project_id, service, component, description, paths, documented, created_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, NULL, '[]', 0, ?5, ?5
         WHERE NOT EXISTS (SELECT 1 FROM components WHERE project_id = ?2 AND service = ?3 AND component = ?4)
           AND (SELECT COUNT(*) FROM (SELECT 1 FROM components WHERE project_id = ?2 AND documented = 0 LIMIT ?6)) < ?6
         ON CONFLICT(project_id, service, component) DO NOTHING`,
      )
      .bind(newId("cmp"), projectId, p.service, p.component, now, AUTO_COMPONENTS_MAX),
  );
}
