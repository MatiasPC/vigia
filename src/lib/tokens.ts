const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(byteCount: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(byteCount)));
}

export function newId(prefix: "prj" | "tok" | "cmp" | "evt" | "iss" | "whk" | "msg" | "mon" | "inc"): string {
  return `${prefix}_${randomHex(16)}`;
}

export function generateIngestToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `vgi_${b64}`;
}

export function shortRef(): string {
  return randomHex(4);
}

async function digest(s: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(s)));
}

export async function sha256Hex(s: string): Promise<string> {
  return toHex(await digest(s));
}

/** Constant-time comparison: compares fixed-length SHA-256 digests, so length never leaks. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([digest(a), digest(b)]);
  // timingSafeEqual is a workerd extension missing from the standard SubtleCrypto typings.
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: BufferSource, b: BufferSource): boolean };
  return subtle.timingSafeEqual(da, db);
}
