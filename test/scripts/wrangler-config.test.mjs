// Runs in Node (vitest project "scripts"): reads wrangler.jsonc, which the Workers runtime cannot see.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// wrangler.jsonc holds no comments, so it parses as JSON (vitest.config.ts relies on that too).
const config = JSON.parse(readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));

describe("wrangler.jsonc", () => {
  it("runs the retention purge once a day at 03:17 UTC", () => {
    expect(config.triggers).toEqual({ crons: ["17 3 * * *"] });
  });
});
