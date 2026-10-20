export interface Bindings {
  DB: D1Database;
  AGENT_TOKEN?: string;
  PUBLIC_URL?: string;
}

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  url: string | null;
  repo_url: string | null;
  created_at: string;
  updated_at: string;
}

export type AppEnv = {
  Bindings: Bindings;
  Variables: { project: ProjectRow; tokenId: string };
};
