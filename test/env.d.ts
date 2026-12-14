import type { D1Migration } from "@cloudflare/vitest-plugin";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      AGENT_READ_TOKEN: string;
      AGENT_TRIAGE_TOKEN: string;
      PUBLIC_URL: string;
    }
  }
}
