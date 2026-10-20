import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import type { AppEnv } from "../env";

export interface ApiErrorExtra {
  field?: string;
  hint?: string;
  issues?: { field: string; message: string }[];
  [k: string]: unknown;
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

export function handleError(err: Error, c: Context<AppEnv>): Response {
  if (err instanceof ApiError) {
    return c.json(errorBody(err), err.status as ContentfulStatusCode, err.headers);
  }
  console.error("internal_error", err);
  return c.json(
    { error: { code: "internal_error", message: "Unexpected server error. Retry; if it persists, check the Worker logs." } },
    500,
  );
}

export function handleNotFound(c: Context<AppEnv>): Response {
  return c.json(
    {
      error: {
        code: "not_found",
        message: `No route for ${c.req.method} ${new URL(c.req.url).pathname}.`,
        hint: "See /llms.txt for the API map",
      },
    },
    404,
  );
}
