import { sha256Hex } from "./tokens";

// Opaque ids (Cloudflare/D1 references, request ids) mix letters and digits with no meaning, so every
// occurrence would open its own issue. Redaction may already have masked digits inside them as "[num]".
// Names such as getUserByEmailV2 switch between letters and digits once or twice; ids do it all the time.
const TOKEN = /\w+(?:\[num\]\w*)*/g;

function collapseOpaqueId(token: string): string {
  const plain = token.replaceAll("[num]", "0000000");
  if (plain.length < 16 || /^[0-9a-f]+$/i.test(token)) return token;
  const switches = plain.match(/[a-z](?=\d)|\d(?=[a-z])/gi)?.length ?? 0;
  return switches >= 4 ? "<id>" : token;
}

export function normalizeMessage(message: string): string {
  return message
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(TOKEN, collapseOpaqueId)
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
