// Vigía reporter. Copy this file verbatim into your app (Node, Edge, Deno). Zero imports.

// ── Privacy ──────────────────────────────────────────────────────────────

// Bounded quantifiers keep the scan linear: unbounded ones are quadratic on long text without "@".
const EMAIL_RE = /[^\s@/\\<>()"',;:]{1,64}@[^\s@/\\<>()"',;:]{1,255}\.[a-z]{2,24}/gi;
// A leading ISO date is matched on its own so it survives; any phone-like run after it is still masked.
const DIGITS_RE = /(\d{4}-\d{2}-\d{2})|\+?\d(?:[\s().-]?\d){6,}/g;
const SENSITIVE_KEY_RE =
  /(passw|secret|token|api[-_]?key|authorization|cookie|e-?mail|phone|celular|tel[eé]fono|dni|cuit|cuil|wa_?id|^to$|^from$|^body$|^text$|^content$|^caption$|^message_?(text|body)$)/i;
// Identifier-like keys keep their digits: the bare word, `<x>_id` / `<x>-id`, or camelCase `<x>Id`.
const ID_WORD_RE = /^(?:id|ref|sha|digest|release|version|fingerprint)$|[_-](?:id|ref|sha|digest|release|version|fingerprint)$/i;
const ID_CAMEL_RE = /(?:Id|Ref|Sha|Digest|Release|Version|Fingerprint)$/;
const MAX_DEPTH = 6;
export const MAX_VALUE_CHARS = 300;
export const MAX_META_BYTES = 4096;
const MAX_EMAIL_CHARS = 320; // longest match EMAIL_RE can produce is 64 + 1 + 255 + 1 + 24 = 345; cut with some slack
const MAX_META_KEYS = 200;
const MAX_NESTED_NODES = 200;

function isIdLikeKey(key: string): boolean {
  return ID_WORD_RE.test(key) || ID_CAMEL_RE.test(key);
}

function redactDigits(text: string): string {
  return text.replace(DIGITS_RE, (m, date?: string) => (date ? m : "[num]"));
}

function redact(text: string, skipDigits: boolean): string {
  const noEmail = text.replace(EMAIL_RE, "[email]");
  return skipDigits ? noEmail : redactDigits(noEmail);
}

// Cuts before redacting so cost never depends on how much text the caller sent.
function redactValue(text: string, skipDigits: boolean): string {
  return redact(text.slice(0, MAX_VALUE_CHARS + MAX_EMAIL_CHARS), skipDigits).slice(0, MAX_VALUE_CHARS);
}

// Walks nested values so sensitive keys deep inside objects/arrays are masked before stringifying.
function sanitizeNested(value: unknown, key: string, depth: number, budget: { nodes: number }): unknown {
  if (budget.nodes-- <= 0) return "[truncated]";
  if (typeof value === "string") return redactValue(value, isIdLikeKey(key));
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, Math.max(budget.nodes, 0)).map((v) => sanitizeNested(v, key, depth + 1, budget));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (budget.nodes <= 0) {
      out._truncated = true;
      break;
    }
    out[k] = SENSITIVE_KEY_RE.test(k) ? "[redacted]" : sanitizeNested(v, k, depth + 1, budget);
  }
  return out;
}

/** Masks emails and long digit runs (phones, ids). ISO dates are kept. */
export function redactText(text: string): string {
  return redact(text, false);
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Flattens arbitrary metadata into a small, redacted, primitive-valued record. */
export function cleanMetadata(meta: unknown): Record<string, string | number | boolean | null> {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return {};
  const out: Record<string, string | number | boolean | null> = {};
  const entries = Object.entries(meta as Record<string, unknown>);
  for (const [key, value] of entries.slice(0, MAX_META_KEYS)) {
    if (value === undefined) continue;
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = "[redacted]";
      continue;
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
      continue;
    }
    let str: string;
    if (typeof value === "string") str = value;
    else {
      try {
        str = JSON.stringify(sanitizeNested(value, key, 0, { nodes: MAX_NESTED_NODES })) ?? "";
      } catch {
        str = "[unserializable]";
      }
    }
    out[key] = redactValue(str, isIdLikeKey(key));
  }
  if (entries.length > MAX_META_KEYS) out._truncated = true;
  if (byteLength(JSON.stringify(out)) <= MAX_META_BYTES) return out;
  const keys = Object.keys(out);
  const kept: Record<string, string | number | boolean | null> = { ...out, _truncated: true };
  while (keys.length > 0 && byteLength(JSON.stringify(kept)) > MAX_META_BYTES) {
    delete kept[keys.pop() as string];
  }
  return kept;
}
