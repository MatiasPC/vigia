import type { Context } from "hono";
import type { z } from "zod";
import { MAX_BODY_BYTES } from "../config";
import type { AppEnv } from "../env";
import { ApiError, fromZod } from "./errors";

export interface BodyOptions {
  /** An empty body is read as `{}` instead of rejected. */
  optional?: boolean;
  /** Reject bodies larger than this many bytes with 413 payload_too_large (default MAX_BODY_BYTES). */
  maxBytes?: number;
  /** Example shown with the invalid_json error. */
  example?: string;
}

const tooLarge = (maxBytes: number) =>
  new ApiError(413, "payload_too_large", `The request body exceeds ${maxBytes} bytes.`, {
    hint: "Send smaller batches (at most 50 events) and keep messages and stacks short.",
  });

/**
 * Reads the body as UTF-8 text, never holding more than `maxBytes` of it: a larger Content-Length is refused
 * up front, and a chunked body is cancelled as soon as it passes the cap (413 payload_too_large).
 */
export async function readBodyText(req: Request, maxBytes: number = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge(maxBytes);
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Reads the request body (capped, see readBodyText) and parses it as JSON (400 invalid_json). */
export async function readJson(c: Context<AppEnv>, opts: BodyOptions = {}): Promise<unknown> {
  const text = await readBodyText(c.req.raw, opts.maxBytes ?? MAX_BODY_BYTES);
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
