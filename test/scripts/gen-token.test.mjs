// Runs in Node (vitest project "scripts"): scripts/gen-token.mjs writes real files with real modes.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(import.meta.dirname, "../../scripts/gen-token.mjs");
const ADMIN_RE = /^vga_[A-Za-z0-9_-]{43}$/;
const READ_RE = /^vgr_[A-Za-z0-9_-]{43}$/;

let home;
let dir; // the default directory under the fake HOME
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vigia-gen-token-"));
  dir = join(home, ".config", "vigia");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Runs the script with HOME pointed at a temporary directory, so the real ~/.config/vigia is never touched. */
function run(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
}

const mode = (p) => statSync(p).mode & 0o777;
const read = (p) => readFileSync(p, "utf8");

describe("npm run gen-token", () => {
  it("writes a new admin and read token to ~/.config/vigia/*.new with mode 600, printing paths but never values", () => {
    const { status, out } = run();
    expect(status).toBe(0);
    const admin = join(dir, "agent-token.new");
    const reader = join(dir, "agent-read-token.new");
    expect(read(admin)).toMatch(ADMIN_RE);
    expect(read(reader)).toMatch(READ_RE);
    expect(mode(admin)).toBe(0o600);
    expect(mode(reader)).toBe(0o600);
    expect(mode(dir)).toBe(0o700);
    expect(out).toContain(admin);
    expect(out).toContain(reader);
    expect(out).toContain("AGENT_TOKEN");
    expect(out).toContain("AGENT_READ_TOKEN");
    expect(out).not.toContain(read(admin));
    expect(out).not.toContain(read(reader));
    expect(out).not.toMatch(/vg[ar]_[A-Za-z0-9_-]{20,}/);
  });

  it("never touches the existing agent-token and url files without --replace", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "agent-token"), "existing-admin-token");
    writeFileSync(join(dir, "url"), "https://hub.example");
    expect(run().status).toBe(0);
    expect(read(join(dir, "agent-token"))).toBe("existing-admin-token");
    expect(read(join(dir, "url"))).toBe("https://hub.example");
  });

  it("refuses to overwrite earlier *.new files and writes nothing", () => {
    expect(run().status).toBe(0);
    const before = read(join(dir, "agent-token.new"));
    const beforeRead = read(join(dir, "agent-read-token.new"));
    const second = run();
    expect(second.status).not.toBe(0);
    expect(second.out).toMatch(/--replace|exists/);
    expect(read(join(dir, "agent-token.new"))).toBe(before);
    expect(read(join(dir, "agent-read-token.new"))).toBe(beforeRead);
    expect(second.out).not.toContain(before);
  });

  it("--replace writes agent-token / agent-read-token, replacing them with mode-600 files; url stays", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "agent-token"), "old-admin-token", { mode: 0o644 });
    writeFileSync(join(dir, "url"), "https://hub.example");
    const { status, out } = run("--replace");
    expect(status).toBe(0);
    const admin = read(join(dir, "agent-token"));
    expect(admin).toMatch(ADMIN_RE);
    expect(read(join(dir, "agent-read-token"))).toMatch(READ_RE);
    expect(mode(join(dir, "agent-token"))).toBe(0o600);
    expect(mode(join(dir, "agent-read-token"))).toBe(0o600);
    expect(read(join(dir, "url"))).toBe("https://hub.example");
    expect(existsSync(join(dir, "agent-token.new"))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(["agent-read-token", "agent-token", "url"]); // no temp files left
    expect(out).not.toContain(admin);
  });

  it("--admin / --read write only that kind; --dir picks another directory", () => {
    const other = join(home, "elsewhere");
    expect(run("--read", "--dir", other).status).toBe(0);
    expect(readdirSync(other)).toEqual(["agent-read-token.new"]);
    expect(run("--admin").status).toBe(0);
    expect(readdirSync(dir)).toEqual(["agent-token.new"]);
  });

  it("--triage writes only the triage token, which the default run leaves out", () => {
    const { status, out } = run("--triage");
    expect(status).toBe(0);
    expect(readdirSync(dir)).toEqual(["agent-triage-token.new"]);
    const token = read(join(dir, "agent-triage-token.new"));
    expect(token).toMatch(/^vgt_[A-Za-z0-9_-]{43}$/);
    expect(out).not.toContain(token);
    expect(run("--triage", "--read").status).not.toBe(0);
  });

  it("unknown arguments print the usage and write nothing", () => {
    const { status, out } = run("--print");
    expect(status).not.toBe(0);
    expect(out).toMatch(/usage/i);
    expect(existsSync(dir)).toBe(false);
  });
});
