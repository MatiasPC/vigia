// Prints the wrangler config to deploy with: wrangler.local.jsonc (private, gitignored) when it exists, else the public template.
import { existsSync } from "node:fs";

const local = new URL("../wrangler.local.jsonc", import.meta.url);
console.log(existsSync(local) ? "wrangler.local.jsonc" : "wrangler.jsonc");
