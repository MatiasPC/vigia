# Install Vigía

Vigía helps you learn about production errors before your customers report them. Your application sends errors to a hub you run; the hub groups similar events, tracks regressions and exposes project and issue context to coding agents through MCP. Agents can investigate and, with an admin token, change hub data. A person still needs to review code changes, deploy fixes and decide whether an incident is resolved. Vigía does not guarantee detection of every failure or attack.

## Choose a deployment

The **Deploy to Cloudflare** button in the repository README is the shortest path. Follow Cloudflare's prompts to create the Worker and D1 database, then set the required secrets and public URL described below. Confirm the resulting Worker serves `/health` before connecting an agent. The button provisions your hub once; each application project is registered separately afterward.

The button imports the public `main` branch. It requires a Git connection
and creates a copy in your account. Choose unused names for the repository,
Worker and D1 database. Check the D1 selector separately before deploying,
especially if you already have a database named `vigia`. If the importer
cannot fetch the repository, use `https://github.com/MatiasPC/vigia/tree/main`
in the repository URL field. For a deployment without a Git connection,
use Wrangler below.

## Deploy manually

Use a Cloudflare account and Node 24.2+ (tested with 24.22.3).
Check the account before creating resources. Pick a unique name if vigia is taken.

```sh
git clone https://github.com/MatiasPC/vigia.git
cd vigia
npm ci
npx wrangler login
npx wrangler whoami
npx wrangler d1 create vigia --update-config=false
cp wrangler.local.example.jsonc wrangler.local.jsonc
npm run gen-token
```

Edit the ignored local config with the Worker name, database name and returned ID.
Keep the binding named DB. Set PUBLIC_URL to the HTTPS origin of the Worker.
If unknown, omit the vars block, then add it after the first deployment and
run `npm run deploy` again. Otherwise cron alerts can point to `vigia.invalid`.

```sh
npm run deploy
npx wrangler secret put AGENT_TOKEN --config wrangler.local.jsonc < ~/.config/vigia/agent-token.new
```

Deploy applies migrations before uploading. The hub rejects agent requests
until the secret is installed. Check `/health` for status `ok`. Keep the
generated files private. Save tokens in a password manager before removing
the temporary files. The generator refuses to overwrite them.

Admin (`vga_`) manages projects and issues. Only project tokens (`vgi_`)
can ingest. For read access install AGENT_READ_TOKEN from agent-read-token.new
using the same secret command. For triage see [email setup](notifications.md).

## Local development

In a fresh clone run `npm ci`. Copy `.dev.vars.example` to `.dev.vars`
and replace the placeholder with a dedicated local admin token. Run
`npm run db:migrate:local` and `npm run dev`. Check
`http://localhost:8787/health`. Run `npm test` and `npm run typecheck`
in another terminal. Never commit local secrets.

## Connect an agent (one-time hub setup)

Use the URL and token for your own hub. In the snippets, replace the example hostname and token. The commands below were checked with Codex CLI and Claude Code CLI help; keep the token private.

**Codex CLI** (HTTP MCP server):

```sh
codex mcp add vigia --url https://vigia.example.workers.dev/mcp --bearer-token-env-var VIGIA_AGENT_TOKEN
```

Set `VIGIA_AGENT_TOKEN` in the environment used to launch Codex to your `vga_...` token. Codex reads that named environment variable for the bearer token.

**Claude Code:**

```sh
claude mcp add --transport http vigia https://vigia.example.workers.dev/mcp --header "Authorization: Bearer $VIGIA_AGENT_TOKEN"
```

Set VIGIA_AGENT_TOKEN in your shell first. This stores the header in Claude Code's MCP configuration. Keep that configuration private. For read-only access, use the `vgr_...` token instead. See each CLI's MCP help for scope and configuration options.

## Add an application project

Connect an agent first, then ask it to use Vigía's `create_project` and `get_integration_guide` tools. This creates a project and its ingest token. Follow the generated integration instructions for your framework, and send a controlled test event. Verify that it appears using `list_issues` or `list_events`. Keep project ingest tokens in the application's secret store; they are distinct from the hub's agent tokens.

The hub stores project metadata, issue summaries and event data in your D1 database. Do not send secrets or personal data in error messages or request context. Agent prompts and MCP results leave your infrastructure for the agent provider you use; review that provider's data handling. Cloudflare usage may incur charges according to your account plan and usage.

## Optional email alerts

Email is not required for issue tracking or MCP. To set up email notifications, follow [the notifications guide](notifications.md), which explains the external routine, recipient configuration, limits and delivery checks. Treat an HTTP success from an intermediary as receipt by that service, not proof that a message arrived in the mailbox.

## Verify the setup

Check `/health`, confirm the agent can call `list_projects`, create a project, send a test event from an application, and confirm the resulting issue is visible through MCP. Email delivery is a separate optional check. If a step fails, see [troubleshooting](troubleshooting.md). For security reporting and supported disclosures, read [SECURITY.md](../SECURITY.md).
