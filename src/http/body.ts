import type { Context } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../env";
import { ApiError, fromZod } from "./errors";

export interface BodyOptions {
  /** An empty body is read as `{}` instead of rejected. */
  optional?: boolean;
  /** Reject bodies larger than this many bytes with 413 payload_too_large. */
  maxBytes?: number;
  /** Example shown with the invalid_json error. */
  example?: string;
}

const encoder = new TextEncoder();

/** Reads the request body as text and parses it as JSON (400 invalid_json, 413 payload_too_large). */
export async function readJson(c: Context<AppEnv>, opts: BodyOptions = {}): Promise<unknown> {
  const tooLarge = () =>
    new ApiError(413, "payload_too_large", `The request body exceeds ${opts.maxBytes} bytes.`, {
      hint: "Send smaller batches (at most 50 events) and keep messages and stacks short.",
    });
  const declared = Number(c.req.header("content-length"));
  if (opts.maxBytes !== undefined && Number.isFinite(declared) && declared > opts.maxBytes) throw tooLarge();
  const text = await c.req.text();
  if (opts.maxBytes !== undefined && encoder.encode(text).byteLength > opts.maxBytes) throw tooLarge();
  if (text.trim() === "") {
    if (!opts.optional) throw new ApiError(400, "invalid_json", "Send a JSON body with Content-Type: application/json.");
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "The request body is not valid JSON.", {
      hint: opts.example ?? `Example: {"slug":"adp","name":"ADP CRM"}`,
    });
  }
}

export async function parseBody<S extends z.ZodType>(c: Context<AppEnv>, schema: S, opts: BodyOptions = {}): Promise<z.infer<S>> {
  const parsed = schema.safeParse(await readJson(c, opts));
  if (!parsed.success) throw fromZod(parsed.error);
  return parsed.data;
}
