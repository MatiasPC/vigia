// Vigía reporter. Copy this file verbatim into your app (Node, Edge, Deno). Zero imports.

// ── Privacy ──────────────────────────────────────────────────────────────

const EMAIL_RE = /[^\s@/\\<>()"',;:]+@[^\s@/\\<>()"',;:]+\.[a-z]{2,}/gi;
const DIGITS_RE = /\+?\d(?:[\s().-]?\d){6,}/g;
const DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;
const SENSITIVE_KEY_RE =
  /(passw|secret|token|api[-_]?key|authorization|cookie|e-?mail|phone|celular|tel[eé]fono|dni|cuit|cuil|wa_?id|^to$|^from$|^body$|^text$|^content$|^caption$|^message_?(text|body)$)/i;
const ID_LIKE_KEY_RE = /(id|ref|sha|digest|release|version|fingerprint)$/i;
const MAX_VALUE_CHARS = 300;
const MAX_META_BYTES = 4096;

function redact(text: string, skipDigits: boolean): string {
  const noEmail = text.replace(EMAIL_RE, "[email]");
  if (skipDigits) return noEmail;
  return noEmail.replace(DIGITS_RE, (m) => (DATE_PREFIX_RE.test(m) ? m : "[num]"));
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
        str = JSON.stringify(value) ?? "";
      } catch {
        str = "[unserializable]";
      }
    }
    out[key] = redact(str, ID_LIKE_KEY_RE.test(key)).slice(0, MAX_VALUE_CHARS);
  }
  if (byteLength(JSON.stringify(out)) <= MAX_META_BYTES) return out;
  const keys = Object.keys(out);
  const kept: Record<string, string | number | boolean | null> = { ...out, _truncated: true };
  while (keys.length > 0 && byteLength(JSON.stringify(kept)) > MAX_META_BYTES) {
    delete kept[keys.pop() as string];
  }
  return kept;
}
