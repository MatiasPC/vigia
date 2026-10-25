// Invisible and control characters are a hidden channel into the agents that read event text (security audit A-L4):
// what a human reviewer cannot see in a transcript must not reach storage. Stripped from every stored event text field:
// C0 and C1 controls and DEL, zero-width characters and marks (U+200B-U+200F), bidi embeddings and overrides
// (U+202A-U+202E) and isolates (U+2066-U+2069), word joiner and invisible operators (U+2060-U+2064), the BOM (U+FEFF)
// and Unicode tags (U+E0000-U+E007F, "ASCII smuggling"). Only stacks keep \n and \t; elsewhere a run of line breaks
// and tabs becomes one space, so words on either side stay apart. Each function is one linear regex pass.

// Controls other than the line breaks and tabs below, plus the invisible format characters.
const HIDDEN = "\\0-\\x08\\x0E-\\x1F\\x7F-\\x84\\x86-\\x9F\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF\\u{E0000}-\\u{E007F}";
// \t \n \v \f \r, NEL and the Unicode line and paragraph separators.
const BREAKS = "\\t\\n\\v\\f\\r\\x85\\u2028\\u2029";

// A run holding at least one break becomes one space; a run of hidden characters only is removed. The first branch
// backtracks at most over one run before the second takes it, so the scan stays linear.
const LINE_RE = new RegExp(`([${HIDDEN}]*[${BREAKS}][${HIDDEN}${BREAKS}]*)|[${HIDDEN}]+`, "gu");
// Stacks: \n and \t stay, every other control (including \r, so CRLF becomes LF) and invisible character goes.
const STACK_RE = new RegExp(`[${HIDDEN}\\v\\f\\r\\x85]+`, "gu");

/** For one-line fields (message, environment, release, metadata keys and values). */
export function stripInvisible(text: string): string {
  return text.replace(LINE_RE, (_run, withBreak: string | undefined) => (withBreak === undefined ? "" : " "));
}

/** For stacks: keeps \n and \t, strips the rest like stripInvisible. */
export function stripInvisibleKeepLines(text: string): string {
  return text.replace(STACK_RE, "");
}
