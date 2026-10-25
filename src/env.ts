export interface Bindings {
  DB: D1Database;
  /** Admin agent token: full access. */
  AGENT_TOKEN?: string;
  /** Optional read-only agent token (vgr_...): GET routes and the read MCP tools only. */
  AGENT_READ_TOKEN?: string;
  PUBLIC_URL?: string;
}

/** What an authenticated agent may do: everything (AGENT_TOKEN) or only read (AGENT_READ_TOKEN). */
export type AgentScope = "admin" | "read";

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
  Variables: { project: ProjectRow; tokenId: string; agentScope: AgentScope };
};
