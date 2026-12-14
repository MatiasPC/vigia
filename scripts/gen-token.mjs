// Generates Vigía agent tokens into files with mode 600 and prints their paths. Never prints a token value:
// a printed token lands in terminal scrollback, CI logs and agent transcripts.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const USAGE = `Usage: npm run gen-token [-- [--admin | --read | --triage] [--dir <dir>] [--replace]]

Writes a new admin agent token (vga_..., the AGENT_TOKEN secret) and a new read-only agent token
(vgr_..., the AGENT_READ_TOKEN secret) to files with mode 600, and prints their paths, never the values.

  --admin       only the admin token
  --read        only the read-only token
  --triage      only a triage token (vgt_..., the AGENT_TRIAGE_TOKEN secret): reads, and records issue verdicts
  --dir <dir>   directory to write to (default: ~/.config/vigia)
  --replace     write agent-token / agent-read-token, replacing existing files
                (default: agent-token.new / agent-read-token.new, never overwriting anything)`;

const KINDS = {
  admin: { prefix: "vga_", file: "agent-token", secret: "AGENT_TOKEN", what: "admin agent token" },
  read: { prefix: "vgr_", file: "agent-read-token", secret: "AGENT_READ_TOKEN", what: "read-only agent token" },
  triage: { prefix: "vgt_", file: "agent-triage-token", secret: "AGENT_TRIAGE_TOKEN", what: "triage agent token" },
};

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { kinds: ["admin", "read"], dir: join(homedir(), ".config", "vigia"), replace: false };
  let only;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--admin" || arg === "--read" || arg === "--triage") {
      if (only && only !== arg) fail("Pass only one of --admin, --read and --triage.");
      only = arg;
    } else if (arg === "--replace") opts.replace = true;
    else if (arg === "--dir") {
      const dir = argv[++i];
      if (!dir) fail("--dir needs a directory.");
      opts.dir = resolve(dir);
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else fail(`Unknown argument: ${arg}`);
  }
  if (only) opts.kinds = [only.slice(2)];
  return opts;
}

/** Creates `path` with mode 600; fails if anything (a file or a symlink) already exists there. */
function writeNew(path, value) {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, value);
  } finally {
    closeSync(fd);
  }
  chmodSync(path, 0o600); // the umask can only drop bits, but say it explicitly
}

/** Replaces `path` atomically with a new mode-600 file, whatever mode the old one had. */
function writeReplacing(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeNew(tmp, value);
  renameSync(tmp, path);
}

const shellQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

const opts = parseArgs(process.argv.slice(2));
const targets = opts.kinds.map((k) => ({ ...KINDS[k], path: join(opts.dir, KINDS[k].file + (opts.replace ? "" : ".new")) }));

if (!opts.replace) {
  const taken = targets.filter((t) => existsSync(t.path));
  if (taken.length > 0) {
    console.error(
      `Not overwriting ${taken.map((t) => t.path).join(" and ")}: it may hold a token that is not installed yet.\n` +
        "Install or delete it first, or pass --replace to write agent-token / agent-read-token directly.",
    );
    process.exit(1);
  }
}

mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
for (const t of targets) {
  const token = t.prefix + randomBytes(32).toString("base64url");
  (opts.replace ? writeReplacing : writeNew)(t.path, token);
  console.log(`Wrote a new ${t.what} (${t.secret}, ${t.prefix}...) to ${t.path} (mode 600).`);
}

console.log("\nThe values are not printed. To install them as Worker secrets without showing them:");
for (const t of targets) console.log(`  npx wrangler secret put ${t.secret} < ${shellQuote(t.path)}`);
console.log("For local dev, append them to .dev.vars:");
for (const t of targets) console.log(`  printf '${t.secret}=%s\\n' "$(cat ${shellQuote(t.path)})" >> .dev.vars`);
