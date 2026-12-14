import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import { MAX_REFLECTED_CHARS } from "../config";
import type { AppEnv } from "../env";

export interface ApiErrorExtra {
  field?: string;
  hint?: string;
  issues?: { field: string; message: string }[];
  [k: string]: unknown;
}

/** A caller-supplied value as echoed in an error message: at most MAX_REFLECTED_CHARS chars, marked when cut. */
export function clip(value: string): string {
  if (value.length <= MAX_REFLECTED_CHARS) return value;
  const cut = value.slice(0, MAX_REFLECTED_CHARS);
  return `${/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

export class ApiError extends Error {
  status: number;
  code: string;
  extra?: ApiErrorExtra;
  headers?: Record<string, string>;

  constructor(status: number, code: string, message: string, extra?: ApiErrorExtra, headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
    this.headers = headers;
  }
}

function pathToField(path: PropertyKey[]): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else out += out ? `.${String(seg)}` : String(seg);
  }
  return out;
}

export function fromZod(err: z.ZodError, prefix = ""): ApiError {
  const issues = err.issues.map((i) => {
    const f = pathToField(i.path);
    const field = prefix ? (f.startsWith("[") ? `${prefix}${f}` : f ? `${prefix}.${f}` : prefix) : f;
    return { field, message: i.message };
  });
  const first = issues[0] ?? { field: prefix, message: "invalid value" };
  return new ApiError(422, "invalid_field", first.message, { field: first.field, issues });
}

export function errorBody(err: ApiError) {
  return { error: { ...err.extra, code: err.code, message: err.message } };
}

/** What callers see for any error that is not an ApiError: nothing about the hub's internals. */
export const INTERNAL_ERROR_BODY = {
  error: { code: "internal_error", message: "Unexpected server error. Retry; if it persists, check the Worker logs." },
};

// Hub tokens and bearer values, wherever they appear in an error's text. Linear: one pass, no nested quantifiers.
const TOKEN_RE = /\bvg[air]_[A-Za-z0-9_-]+/g;
const BEARER_RE = /\b(Bearer\s+)\S+/gi;

/** Removes hub tokens, bearer values and the given secret values from text bound for the logs. */
export function scrubSecrets(text: string, secrets: (string | undefined)[] = []): string {
  let out = text.replace(TOKEN_RE, "[token]").replace(BEARER_RE, "$1[token]");
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join("[secret]");
  return out;
}

/** Logs an unexpected error (name, message, stack) with secrets scrubbed. */
export function logError(tag: string, err: unknown, secrets: (string | undefined)[] = []): void {
  const e = err instanceof Error ? err : new Error(String(err));
  console.error(tag, scrubSecrets(`${e.name}: ${e.message}`, secrets), scrubSecrets(e.stack ?? "", secrets));
}

export function handleError(err: Error, c: Context<AppEnv>): Response {
  if (err instanceof ApiError) {
    return c.json(errorBody(err), err.status as ContentfulStatusCode, err.headers);
  }
  logError("internal_error", err, [c.env?.AGENT_TOKEN, c.env?.AGENT_READ_TOKEN, c.env?.AGENT_TRIAGE_TOKEN]);
  return c.json(INTERNAL_ERROR_BODY, 500);
}

export function handleNotFound(c: Context<AppEnv>): Response {
  return c.json(
    {
      error: {
        code: "not_found",
        message: `No route for ${c.req.method} ${clip(new URL(c.req.url).pathname)}.`,
        hint: "See /llms.txt for the API map",
      },
    },
    404,
  );
}
