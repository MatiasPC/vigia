// Invisible and control characters are a hidden channel into the agents that read event text (security audit A-L4):
// what a human reviewer cannot see in a transcript must not reach storage. Stripped from every stored event text field:
// C0 and C1 controls and DEL, zero-width characters and marks (U+200B-U+200F), bidi embeddings and overrides
// (U+202A-U+202E) and isolates (U+2066-U+2069), word joiner and invisible operators (U+2060-U+2064), the BOM (U+FEFF),
// Unicode tags (U+E0000-U+E007F, "ASCII smuggling"), variation selectors (U+FE00-U+FE0F, U+E0100-U+E01EF: they can
// carry arbitrary bytes after any visible character; an emoji loses its VS16), the Arabic letter mark (U+061C), the
// Mongolian vowel separator (U+180E), the soft hyphen (U+00AD), interlinear annotation controls (U+FFF9-U+FFFB) and
// the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0). Only stacks keep \n and \t; elsewhere a run of line breaks
// and tabs becomes one space, so words on either side stay apart.
// Cost: linear, with constant replacements only (no per-match callback, which costs about four times as much on
// text crafted to match at every other char): at most 1.5 ms per 128K chars, and ingest strips no more chars than
// the redaction budget lets the redactor read.

// Controls other than the line breaks and tabs below, plus the invisible format characters.
const HIDDEN =
  "\\0-\\x08\\x0E-\\x1F\\x7F-\\x84\\x86-\\x9F\\xAD\\u061C\\u115F\\u1160\\u180E\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069" +
  "\\u3164\\uFE00-\\uFE0F\\uFEFF\\uFFA0\\uFFF9-\\uFFFB\\u{E0000}-\\u{E007F}\\u{E0100}-\\u{E01EF}";
// \t \n \v \f \r, NEL and the Unicode line and paragraph separators.
const BREAKS = "\\t\\n\\v\\f\\r\\x85\\u2028\\u2029";

const HIDDEN_RE = new RegExp(`[${HIDDEN}]+`, "gu");
const BREAKS_RE = new RegExp(`[${BREAKS}]+`, "gu");
// Stacks: \n and \t stay, every other control (including \r, so CRLF becomes LF) and invisible character goes.
const STACK_RE = new RegExp(`[${HIDDEN}\\v\\f\\r\\x85]+`, "gu");

/**
 * For one-line fields (message, environment, release, metadata keys and values). Two native passes: hidden
 * characters go first, so breaks they separated collapse into the same single space.
 */
export function stripInvisible(text: string): string {
  return text.replace(HIDDEN_RE, "").replace(BREAKS_RE, " ");
}

/** For stacks: keeps \n and \t, strips the rest like stripInvisible. */
export function stripInvisibleKeepLines(text: string): string {
  return text.replace(STACK_RE, "");
}
