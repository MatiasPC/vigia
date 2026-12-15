// Runs in Node (vitest project "scripts"): reads wrangler.jsonc, which the Workers runtime cannot see.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// wrangler.jsonc holds no comments, so it parses as JSON (vitest.config.ts relies on that too).
const config = JSON.parse(readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"));

/** The example drives `npm run deploy` once copied (README): it must run the same cron as wrangler.jsonc. */
const stripComments = (text) =>
  text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str ?? "").replace(/,(\s*[}\]])/g, "$1");

/** Personal-value regex fragments: `.personal-values` (git-ignored, one per line, # comments) or env VIGIA_PERSONAL_VALUES (`|`-separated). */
function personalValues() {
  const file = new URL("../../.personal-values", import.meta.url);
  const fromFile = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
    : [];
  const fromEnv = (process.env.VIGIA_PERSONAL_VALUES ?? "").split("|").map((l) => l.trim()).filter(Boolean);
  return [...fromFile, ...fromEnv];
}
const personal = personalValues();

// Quiet mode keeps matching lines and values out of test output, including on errors.
function trackedMatch(pattern, cwd) {
  try {
    execFileSync("git", ["grep", "-q", "-I", "-E", "-e", pattern, "--", "."], {
      cwd, stdio: "pipe",
    });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw new Error("Could not check tracked files for private values");
  }
}

describe("wrangler.jsonc", () => {
  it("runs every minute: the monitor pass, plus the retention purge at 03:17 UTC (src/index.ts)", () => {
    expect(config.triggers).toEqual({ crons: ["* * * * *"] });
  });
  it("the local config example runs the same cron triggers", () => {
    const example = JSON.parse(stripComments(readFileSync(new URL("../../wrangler.local.example.jsonc", import.meta.url), "utf8")));
    expect(example.triggers).toEqual(config.triggers);
  });
  it("serves ./assets (v.js) as static assets, and the local config example does too", () => {
    expect(config.assets).toEqual({ directory: "./assets" });
    const example = JSON.parse(stripComments(readFileSync(new URL("../../wrangler.local.example.jsonc", import.meta.url), "utf8")));
    expect(example.assets).toEqual(config.assets);
  });
  it("is a public template: no personal URL, placeholder database id", () => {
    expect(config.vars?.PUBLIC_URL).toBeUndefined();
    expect(config.d1_databases[0].database_id).toBe("00000000-0000-0000-0000-000000000000");
  });
  it("ignores the local config", () => {
    expect(readFileSync(new URL("../../.gitignore", import.meta.url), "utf8")).toMatch(/^wrangler\.local\.jsonc$/m);
  });
  it("detects a fictional value in tracked documentation without displaying it", () => {
    const cwd = mkdtempSync(join(tmpdir(), "vigia-privacy-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd, stdio: "pipe" });
      mkdirSync(join(cwd, "docs"));
      writeFileSync(join(cwd, "docs", "example.md"), "fictional-privacy-marker-731\n");
      execFileSync("git", ["add", "docs"], { cwd, stdio: "pipe" });
      expect(trackedMatch("fictional-privacy-marker-731", cwd)).toBe(true);
      expect(trackedMatch("absent-privacy-marker-731", cwd)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it("has no private key headers in tracked text files", () => {
    const header = "-----BEGIN " + "([A-Z]+ )?PRIVATE KEY-----";
    expect(trackedMatch(header)).toBe(false);
  });
  it.skipIf(personal.length === 0)("has no configured personal values in tracked files", () => {
    expect(trackedMatch(personal.join("|"))).toBe(false);
  });
});
