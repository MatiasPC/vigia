// Vigía reporter. Copy this file verbatim into your app (Node, Edge, Deno). Zero imports.

// ── Privacy ──────────────────────────────────────────────────────────────

const EMAIL_RE = /[^\s@/\\<>()"',;:]+@[^\s@/\\<>()"',;:]+\.[a-z]{2,}/gi;
const DIGITS_RE = /\+?\d(?:[\s().-]?\d){6,}/g;
const DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;
const SENSITIVE_KEY_RE =
  /(passw|secret|token|api[-_]?key|authorization|cookie|e-?mail|phone|celular|tel[eé]fono|dni|cuit|cuil|wa_?id|^to$|^from$|^body$|^text$|^content$|^caption$|^message_?(text|body)$)/i;
// Identifier-like keys keep their digits: the bare word, `<x>_id` / `<x>-id`, or camelCase `<x>Id`.
const ID_WORD_RE = /^(?:id|ref|sha|digest|release|version|fingerprint)$|[_-](?:id|ref|sha|digest|release|version|fingerprint)$/i;
const ID_CAMEL_RE = /(?:Id|Ref|Sha|Digest|Release|Version|Fingerprint)$/;
const MAX_DEPTH = 6;
const MAX_VALUE_CHARS = 300;
const MAX_META_BYTES = 4096;

function isIdLikeKey(key: string): boolean {
  return ID_WORD_RE.test(key) || ID_CAMEL_RE.test(key);
}

function redactDigits(text: string): string {
  return text.replace(DIGITS_RE, (m) =>
    // Keep only the 10-char date; whatever follows it is still checked for phone-like runs.
    DATE_PREFIX_RE.test(m) ? m.slice(0, 10) + redactDigits(m.slice(10)) : "[num]",
  );
}

function redact(text: string, skipDigits: boolean): string {
  const noEmail = text.replace(EMAIL_RE, "[email]");
  return skipDigits ? noEmail : redactDigits(noEmail);
}

// Walks nested values so sensitive keys deep inside objects/arrays are masked before stringifying.
function sanitizeNested(value: unknown, key: string, depth: number): unknown {
  if (typeof value === "string") return redact(value, isIdLikeKey(key));
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.map((v) => sanitizeNested(v, key, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? "[redacted]" : sanitizeNested(v, k, depth + 1);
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
  for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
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
        str = JSON.stringify(sanitizeNested(value, key, 0)) ?? "";
      } catch {
        str = "[unserializable]";
      }
    }
    out[key] = redact(str, isIdLikeKey(key)).slice(0, MAX_VALUE_CHARS);
  }
  if (byteLength(JSON.stringify(out)) <= MAX_META_BYTES) return out;
  const keys = Object.keys(out);
  const kept: Record<string, string | number | boolean | null> = { ...out, _truncated: true };
  while (keys.length > 0 && byteLength(JSON.stringify(kept)) > MAX_META_BYTES) {
    delete kept[keys.pop() as string];
  }
  return kept;
}
