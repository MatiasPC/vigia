import { readFileSync } from "node:fs";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export const TEST_AGENT_TOKEN = "test-agent-token-0123456789abcdef0123";
export const TEST_READ_TOKEN = "vgr_test-read-token-0123456789abcdef0123";

// Tests see the deployed PUBLIC_URL from wrangler.jsonc even when .dev.vars overrides it for `wrangler dev`.
// (wrangler.jsonc holds no comments, so it parses as JSON.)
const { vars } = JSON.parse(readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8")) as { vars?: { PUBLIC_URL?: string } };

export default defineConfig(async () => ({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                AGENT_TOKEN: TEST_AGENT_TOKEN,
                AGENT_READ_TOKEN: TEST_READ_TOKEN,
                ...(vars?.PUBLIC_URL ? { PUBLIC_URL: vars.PUBLIC_URL } : {}),
                TEST_MIGRATIONS: await readD1Migrations("./migrations"),
              },
            },
          }),
        ],
        test: { name: "workers", include: ["test/*.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
      },
      // Node-side scripts (file modes, child processes) cannot run inside workerd.
      { test: { name: "scripts", include: ["test/scripts/*.test.mjs"], environment: "node" } },
    ],
  },
}));
