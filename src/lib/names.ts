/**
 * Makes a service/component name from an event valid instead of rejecting it, so reporting never loses an
 * error over naming. Next.js route patterns become `:param` and route groups are dropped.
 * Only event ingestion uses this; catalog inputs stay strict so agents get feedback there.
 */
export function normalizeEventName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\[\[\.\.\.([^\][]*)\]\]/g, ":$1")
    .replace(/\[\.\.\.([^\][]*)\]/g, ":$1")
    .replace(/\[([^\][]*)\]/g, ":$1")
    .replace(/\([^()]*\)\//g, "")
    .replace(/\/\([^()]*\)$/, "")
    .replace(/\([^()]*\)/g, "")
    .replace(/[^a-z0-9._:/-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 80);
}
