import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export const TEST_AGENT_TOKEN = "test-agent-token-0123456789abcdef0123";
export const TEST_READ_TOKEN = "vgr_test-read-token-0123456789abcdef0123";
export const TEST_TRIAGE_TOKEN = "vgt_test-triage-token-0123456789abcdef01";

// Tests always see this PUBLIC_URL, even when .dev.vars overrides it for `wrangler dev`.
export const TEST_PUBLIC_URL = "https://vigia.example.com";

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
                AGENT_TRIAGE_TOKEN: TEST_TRIAGE_TOKEN,
                PUBLIC_URL: TEST_PUBLIC_URL,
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
