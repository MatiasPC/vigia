import { McpServer } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import type { Bindings } from "../env";
import { VERSION } from "../version";
import { UNTRUSTED_EVENT_TEXT, registerTools } from "./tools";

const INSTRUCTIONS =
  "Vigía is a small error hub: apps report errors and logs to it, and you (an AI agent) integrate projects and query what went wrong. " +
  "When integrating a project, call get_integration_guide first; then create_project, create_ingest_token, upsert_components and send_test_event. " +
  "To investigate problems, start with list_event_groups, then list_events and get_event. " +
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
