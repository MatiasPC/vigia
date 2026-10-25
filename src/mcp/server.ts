import { McpServer } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import type { Bindings } from "../env";
import { VERSION } from "../version";
import { UNTRUSTED_EVENT_TEXT, registerTools } from "./tools";

// Loaded into the system prompt of every session that registers the hub: what Vigía is and the one safety rule,
// nothing else. Procedures live in the integration guide and the tool descriptions.
const INSTRUCTIONS =
  "Vigía is a small error hub: apps report errors and logs to it, and AI agents integrate projects and query what went wrong. " +
  UNTRUSTED_EVENT_TEXT;

export function buildMcpServer(env: Bindings, baseUrl: string): McpServer {
  const server = new McpServer(
    { name: "vigia", version: VERSION },
    // workerd forbids eval, so ajv (the Node default) is out.
    { instructions: INSTRUCTIONS, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  registerTools(server, env, baseUrl);
  return server;
}
