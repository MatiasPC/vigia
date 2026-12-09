// Runs in Node (vitest project "scripts"): reads wrangler.jsonc, which the Workers runtime cannot see.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// wrangler.jsonc holds no comments, so it parses as JSON (vitest.config.ts relies on that too).
const config = JSON.parse(readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));

describe("wrangler.jsonc", () => {
  it("runs every minute: the monitor pass, plus the retention purge at 03:17 UTC (src/index.ts)", () => {
    expect(config.triggers).toEqual({ crons: ["* * * * *"] });
  });
  it("is a public template: no personal URL, placeholder database id", () => {
    expect(config.vars?.PUBLIC_URL).toBeUndefined();
    expect(config.d1_databases[0].database_id).toBe("00000000-0000-0000-0000-000000000000");
  });
  it("ignores the local config", () => {
    expect(readFileSync(new URL("../../.gitignore", import.meta.url), "utf8")).toMatch(/^wrangler\.local\.jsonc$/m);
  });
  it("finds no personal values anywhere tracked", () => {
    let out = "";
    try {
      out = execFileSync(
        "git",
        ["grep", "-n", "-I", "-E", "matiasperaltacharro|b14110ce|essenza|turnos|terraza|opting|\\badp\\b", "--", ".", ":!docs", ":!package-lock.json", ":!test/scripts/wrangler-config.test.mjs"],
        { encoding: "utf8" },
      ).trim();
    } catch (e) {
      if (e.status !== 1) throw e; // git grep exits 1 when nothing matches
    }
    expect(out).toBe("");
  });
});
