import { maskDigits, maskEmails } from "./redact";

/**
 * Makes a service/component name from an event valid instead of rejecting it, so reporting never loses an
 * error over naming. Next.js route patterns become `:param` and route groups are dropped. Emails become
 * `:email` and long digit runs `:num`, so personal data never reaches events, counters or the catalog.
 * Only event ingestion uses this; catalog inputs stay strict so agents get feedback there.
 */
// Bounds every regex below: input is cut before any scan, so cost never depends on what the caller sent.
const MAX_RAW = 512;

export function normalizeEventName(raw: string): string {
  const lowered = raw
    .slice(0, MAX_RAW)
    .trim()
    .toLowerCase()
    .replace(/\[\[\.\.\.([^\][]*)\]\]/g, ":$1")
    .replace(/\[\.\.\.([^\][]*)\]/g, ":$1")
    .replace(/\[([^\][]*)\]/g, ":$1")
    .replace(/\([^()]*\)\//g, "")
    .replace(/\/\([^()]*\)$/, "")
    .replace(/\([^()]*\)/g, "");
  // Emails before "@" is replaced below; digit runs after, once separators like "+" or " " became "-".
  const cleaned = maskEmails(lowered, ":email").replace(/[^a-z0-9._:/-]+/g, "-");
  const out = maskDigits(cleaned, ":num")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 80);
  let end = out.length;
  while (end > 0 && out[end - 1] === "-") end--;
  return out.slice(0, end);
}
