import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expect, it } from "vitest";

it("keeps all relative onboarding links available in a clean checkout", () => {
  for (const file of ["README.md", "docs/installation.md", "docs/notifications.md", "docs/troubleshooting.md", "docs/architecture.md", "SECURITY.md"]) {
    const markdown = readFileSync(file, "utf8");
    for (const [, target] of markdown.matchAll(/\]\(([^)]+)\)/g)) {
      if (/^(https?:|#)/.test(target)) continue;
      expect(existsSync(resolve(dirname(file), target.split("#")[0])), file + " links to " + target).toBe(true);
    }
  }
});
