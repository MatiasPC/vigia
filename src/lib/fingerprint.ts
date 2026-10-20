import { sha256Hex } from "./tokens";

export function normalizeMessage(message: string): string {
  return message
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, "<hex>")
    .replace(/\d+(?:\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

export async function fingerprint(p: {
  projectId: string;
  environment: string | null;
  service: string;
  component: string;
  type: string;
  message: string;
}): Promise<string> {
  const input = [p.projectId, p.environment ?? "", p.service, p.component, p.type, normalizeMessage(p.message)].join("\n");
  return (await sha256Hex(input)).slice(0, 16);
}
