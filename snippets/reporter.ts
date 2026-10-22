// Vigía reporter, version 2. Copy this file verbatim into your app (Node, Edge, Deno). Zero imports.
// Source: <hub>/snippets/reporter.ts
// Never throws, never waits longer than its timeout (+100 ms), never sends raw emails or long digit runs.
// Sends at most 30 events a minute per process, and pauses for Retry-After when the hub answers 429.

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
const MAX_KEY_CHARS = 64;
const MAX_NESTED_NODES = 200;

function isIdLikeKey(key: string): boolean {
  return ID_WORD_RE.test(key) || ID_CAMEL_RE.test(key);
}

/** Replaces every email with `mark`. */
export function maskEmails(text: string, mark: string): string {
  return text.replace(EMAIL_RE, mark);
}

/** Replaces every long digit run (phones, ids) with `mark`; a leading ISO date is kept. */
export function maskDigits(text: string, mark: string): string {
  return text.replace(DIGITS_RE, (m, date?: string) => (date ? m : mark));
}

function redact(text: string, skipDigits: boolean): string {
  const noEmail = maskEmails(text, "[email]");
  return skipDigits ? noEmail : maskDigits(noEmail, "[num]");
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

/**
 * Redacts, then cuts to `max` chars. The input is pre-cut with slack so cost stays bounded
 * but an email straddling the boundary is still masked whole. Never leaves half a surrogate pair.
 * `keepDigits` keeps digit runs (for identifiers such as a release sha); emails are always masked.
 */
export function cutAndRedact(text: string, max: number, keepDigits = false): string {
  const out = redact(text.slice(0, max + MAX_EMAIL_CHARS), keepDigits).slice(0, max);
  return /[\ud800-\udbff]$/.test(out) ? out.slice(0, -1) : out;
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Flattens arbitrary metadata into a small, redacted, primitive-valued record. */
export function cleanMetadata(meta: unknown): Record<string, string | number | boolean | null> {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return {};
  const out: Record<string, string | number | boolean | null> = {};
  const entries = Object.entries(meta as Record<string, unknown>);
  for (const [rawKey, value] of entries.slice(0, MAX_META_KEYS)) {
    if (value === undefined) continue;
    // Keys are data too (an email or a phone used as a key): masked like values and clipped.
    const key = cutAndRedact(rawKey, MAX_KEY_CHARS);
    if (SENSITIVE_KEY_RE.test(rawKey)) {
      out[key] = "[redacted]";
      continue;
    }
    if (typeof value === "number") {
      // A phone or document number sent as a number is masked exactly like its string form.
      const text = String(value);
      const masked = redactValue(text, isIdLikeKey(rawKey));
      out[key] = masked === text ? value : masked;
      continue;
    }
    if (value === null || typeof value === "boolean") {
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
    out[key] = redactValue(str, isIdLikeKey(rawKey));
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

// ── Delivery ─────────────────────────────────────────────────────────────

export type Severity = "info" | "warning" | "error" | "critical";

export interface VigiaContext {
  service: string;
  component: string;
  severity?: Severity;
  metadata?: Record<string, unknown>;
  /** The app's own short ref, if it already shows users one. Used as the event ref when it matches [A-Za-z0-9_-]{1,64}. */
  ref?: string;
}

export interface VigiaConfig {
  url?: string;
  token?: string;
  environment?: string;
  release?: string;
  /** Receives the send promise; pass Next's `after`, Vercel's `waitUntil` or `EdgeRuntime.waitUntil`. */
  waitUntil?: (p: Promise<unknown>) => void;
  timeoutMs?: number;
  log?: boolean;
}

export interface VigiaEvent {
  service: string;
  component: string;
  message: string;
  type?: "error" | "log";
  severity?: Severity;
  metadata?: Record<string, unknown>;
  /** See VigiaContext.ref. */
  ref?: string;
}

export const MAX_MESSAGE_CHARS = 1024;
export const MAX_STACK_CHARS = 16384;
/** In-flight sends allowed at once; past this, events are only logged to the console. */
export const MAX_PENDING_SENDS = 50;
/** Sends allowed per minute per process; past this, events are only logged to the console. */
export const MAX_SENDS_PER_MINUTE = 30;
const DEFAULT_TIMEOUT_MS = 2000;
/** How long past its timeout a send may take when `fetch` ignores the abort signal. */
const ABORT_GRACE_MS = 100;
const DEFAULT_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 86_400_000;

let config: VigiaConfig = {};
const pending = new Set<Promise<void>>();
const reported = new WeakMap<object, string>();
let pausedUntil = 0; // after a 429, nothing is sent before this time
let windowStart = 0;
let sentInWindow = 0;

/** Merges into the current config. Values left unset fall back to environment variables. */
export function configureVigia(next: VigiaConfig): void {
  config = { ...config, ...next };
}

function envVar(name: string): string | undefined {
  try {
    const g = globalThis as unknown as {
      process?: { env?: Record<string, string | undefined> };
      Deno?: { env: { get(k: string): string | undefined } };
    };
    const v = g.process?.env?.[name];
    if (v) return v;
  } catch {
    // fall through to Deno
  }
  try {
    const g = globalThis as unknown as { Deno?: { env: { get(k: string): string | undefined } } };
    return g.Deno?.env.get(name) || undefined;
  } catch {
    return undefined;
  }
}

function firstEnv(...names: string[]): string | undefined {
  for (const n of names) {
    const v = envVar(n);
    if (v) return v;
  }
  return undefined;
}

function newRef(): string {
  try {
    const b = new Uint8Array(4);
    globalThis.crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  } catch {
    return Math.random().toString(16).slice(2, 10).padEnd(8, "0");
  }
}

const REF_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The caller's own ref when well-formed, otherwise a fresh one. */
function pickRef(supplied: unknown): string {
  return typeof supplied === "string" && REF_RE.test(supplied) ? supplied : newRef();
}

function describeError(error: unknown): { message: string; stack?: string } {
  try {
    if (error !== null && typeof error === "object") {
      const custom = (error as { mensajeReporte?: unknown }).mensajeReporte;
      const stack = (error as { stack?: unknown }).stack;
      const message = (error as { message?: unknown }).message;
      const text = typeof custom === "string" && custom ? custom : typeof message === "string" ? message : "";
      return { message: text || `Non-Error thrown: ${typeof error}`, stack: typeof stack === "string" ? stack : undefined };
    }
    if (typeof error === "string" && error) return { message: error };
  } catch {
    // hostile getters: fall through
  }
  return { message: `Non-Error thrown: ${typeof error}` };
}

function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

/** Claims one send: false while paused after a 429, or once this minute's sends are spent. */
function takeSendSlot(): boolean {
  const now = Date.now();
  // A pause longer than the 24 h cap can only mean the clock went back: ignore it rather than go silent.
  if (now < pausedUntil && pausedUntil - now <= MAX_PAUSE_MS) return false;
  if (now - windowStart >= 60_000 || now < windowStart) {
    windowStart = now;
    sentInWindow = 0;
  }
  if (sentInWindow >= MAX_SENDS_PER_MINUTE) return false;
  sentInWindow++;
  return true;
}

/** Retry-After as whole seconds, capped at 24 h; missing or anything else means 60 s. */
function retryAfterMs(res: Response): number {
  try {
    const value = res.headers.get("retry-after")?.trim() ?? "";
    if (/^\d{1,10}$/.test(value)) return Math.min(Number(value) * 1000, MAX_PAUSE_MS);
  } catch {
    // unreadable headers: default pause
  }
  return DEFAULT_PAUSE_MS;
}

async function post(url: string, token: string, body: string, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Bounds the send even when fetch ignores its abort signal and never settles.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("send timed out"), { name: "TimeoutError" })), timeoutMs + ABORT_GRACE_MS);
    });
    const res = await Promise.race([
      fetch(`${url.replace(/\/+$/, "")}/api/v1/events`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body,
        signal: timeoutSignal(timeoutMs),
      }),
      deadline,
    ]);
    try {
      res.body?.cancel().catch(() => {});
    } catch {
      // body already consumed
    }
    if (res.status === 429) {
      const ms = retryAfterMs(res);
      pausedUntil = Math.max(pausedUntil, Date.now() + ms);
      console.error(`[vigia] hub responded 429; sends paused for ${Math.ceil(ms / 1000)}s`);
    } else if (!res.ok) {
      console.error(`[vigia] hub responded ${res.status}`);
    }
  } catch (e) {
    let name = "Error";
    try {
      name = String((e as { name?: unknown })?.name || "Error");
    } catch {
      // keep default
    }
    console.error(`[vigia] send failed: ${name}`);
  } finally {
    clearTimeout(timer);
  }
}

function deliver(
  ev: { service: string; component: string; type: "error" | "log"; severity: Severity; message: string; stack?: string; metadata?: Record<string, unknown> },
  ref: string,
): void {
  const message = cutAndRedact(ev.message, MAX_MESSAGE_CHARS);
  if (config.log !== false) {
    console.error("[vigia] " + JSON.stringify({ ref, service: ev.service, component: ev.component, severity: ev.severity, message }));
  }
  const url = config.url ?? envVar("VIGIA_URL");
  const token = config.token ?? envVar("VIGIA_INGEST_TOKEN");
  if (!url || !token || pending.size >= MAX_PENDING_SENDS || !takeSendSlot()) return;
  const payload = {
    service: ev.service,
    component: ev.component,
    type: ev.type,
    severity: ev.severity,
    message,
    stack: ev.stack === undefined ? undefined : cutAndRedact(ev.stack, MAX_STACK_CHARS),
    ref,
    environment: config.environment ?? firstEnv("VIGIA_ENVIRONMENT", "VERCEL_ENV", "NODE_ENV") ?? "unknown",
    release: config.release ?? firstEnv("VIGIA_RELEASE", "VERCEL_GIT_COMMIT_SHA"),
    occurred_at: new Date().toISOString(),
    metadata: cleanMetadata(ev.metadata),
  };
  const timeoutMs = typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
  const send: Promise<void> = post(url, token, JSON.stringify(payload), timeoutMs).finally(() => pending.delete(send));
  pending.add(send);
  try {
    const r: unknown = config.waitUntil?.(send);
    if (r !== null && typeof r === "object" && typeof (r as { then?: unknown }).then === "function") {
      (r as PromiseLike<unknown>).then(undefined, () => {});
    }
  } catch {
    // no request context to extend: the promise is still tracked by flushVigia
  }
}

/** Reports a caught error. Returns a short ref to show the user; never throws. */
export function reportError(error: unknown, ctx: VigiaContext): string {
  let ref: string | undefined;
  try {
    if (error !== null && typeof error === "object") {
      const seen = reported.get(error);
      if (seen) return seen;
    }
    ref = pickRef(ctx.ref);
    if (error !== null && typeof error === "object") reported.set(error, ref);
    const { message, stack } = describeError(error);
    deliver(
      { service: ctx.service, component: ctx.component, type: "error", severity: ctx.severity ?? "error", message, stack, metadata: ctx.metadata },
      ref,
    );
  } catch {
    // delivery must never surface to the caller; the ref was already assigned
  }
  return ref ?? newRef();
}

/** Reports an event without an error object (a log line or a handled failure). Never throws. */
export function reportEvent(ev: VigiaEvent): string {
  try {
    const ref = pickRef(ev.ref);
    const type = ev.type ?? "error";
    deliver(
      { service: ev.service, component: ev.component, type, severity: ev.severity ?? (type === "error" ? "error" : "info"), message: String(ev.message), metadata: ev.metadata },
      ref,
    );
    return ref;
  } catch {
    return newRef();
  }
}

/** Resolves when every in-flight send has settled (each within its timeout + 100 ms). Call before a short-lived process exits. */
export async function flushVigia(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled(Array.from(pending));
}
