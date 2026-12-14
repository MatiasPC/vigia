import { McpServer, type CallToolResult, type RegisteredTool } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import type { AgentScope, Bindings } from "../env";
import { INTERNAL_ERROR_BODY, logError } from "../http/errors";
import { VERSION } from "../version";
import { READ_TOOLS, TRIAGE_TOOLS, UNTRUSTED_EVENT_TEXT, registerTools, type ToolRegistrar } from "./tools";

// Loaded into the system prompt of every session that registers the hub: what Vigía is and the one safety rule,
// nothing else. Procedures live in the integration guide and the tool descriptions.
const INSTRUCTIONS =
  "Vigía is a small error hub: apps report errors and logs to it, and AI agents integrate projects and query what went wrong. " +
  UNTRUSTED_EVENT_TEXT;

const INTERNAL_RESULT: CallToolResult = { content: [{ type: "text", text: JSON.stringify(INTERNAL_ERROR_BODY, null, 2) }], isError: true };

type AnyCallback = (...args: never[]) => unknown;

/**
 * The MCP boundary for every tool: an unexpected (non-ApiError) failure reaches the agent as the generic
 * internal_error body and the Worker logs without secrets; a read-scoped session keeps only READ_TOOLS,
 * a triage one those plus TRIAGE_TOOLS (allowlists, so a tool added later is admin-only unless it is listed there).
 */
function scopedRegistrar(server: McpServer, env: Bindings, scope: AgentScope): ToolRegistrar {
  const register = server.registerTool.bind(server) as unknown as (name: string, config: unknown, cb: AnyCallback) => RegisteredTool;
  const registerTool = (name: string, config: unknown, cb: AnyCallback) => {
    const guarded = async (...args: never[]) => {
      try {
        return await cb(...args);
      } catch (err) {
        logError(`mcp_tool_error ${name}`, err, [env.AGENT_TOKEN, env.AGENT_READ_TOKEN, env.AGENT_TRIAGE_TOKEN]);
        return INTERNAL_RESULT;
      }
    };
    const tool = register(name, config, guarded);
    if (scope !== "admin" && !READ_TOOLS.has(name) && !(scope === "triage" && TRIAGE_TOOLS.has(name))) tool.remove();
    return tool;
  };
  return { registerTool: registerTool as unknown as McpServer["registerTool"] };
}

export function buildMcpServer(env: Bindings, baseUrl: string, scope: AgentScope): McpServer {
  const server = new McpServer(
    { name: "vigia", version: VERSION },
    // workerd forbids eval, so ajv (the Node default) is out.
    { instructions: INSTRUCTIONS, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  registerTools(scopedRegistrar(server, env, scope), env, baseUrl);
  return server;
}
