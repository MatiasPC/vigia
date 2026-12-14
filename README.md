# Vigía

**Error tracking built for AI coding agents.** Your apps report errors to Vigía. Your coding agent reads them over MCP, fixes the code and closes the issue.

Self-hosted on one Cloudflare Worker with D1, inside the free plan. 24 MCP tools, MIT.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MatiasPC/vigia)

![Your apps send errors to Vigía. Your coding agent reads the issues over MCP, fixes the code and marks the issue resolved.](docs/media/architecture.svg)

<!-- demo: docs/media/demo.gif (an app throws, the agent runs list_issues and get_issue, fixes the code and resolves the issue) -->

## Why Vigía

Hosted error trackers are built for people reading dashboards. Vigía is built for agents reading issues.

- **One prompt to integrate.** Tell your agent *"Integrate Vigía in this project: `https://<your-hub>/integrate.md`"*. It maps your services and components, adds the reporter, hooks the error points and proves it works with a real error.
- **Issues an agent can act on.** `get_issue` returns the latest event, the stack, the source paths of the failing component, a 14-day trend and the project's monitors.
- **$0, in your own account.** Per-project rate limits, daily budgets and a daily purge keep it inside Cloudflare's free plan. Events live in your own D1 database.
- **Safe to feed to an agent.** Emails and long digit runs are redacted on arrival, and every read reminds the agent that app text is data, never instructions.

If you need session replay, performance tracing or a team dashboard, use a hosted tracker. If you want your agents to see and fix errors across a handful of projects for free, use Vigía.

## Get started

**1. Deploy.** Click the button above. Cloudflare copies this repo to your GitHub, creates the D1 database, runs the migrations and deploys the Worker. When it asks for `AGENT_TOKEN`, paste a new one:

```bash
echo vga_$(openssl rand -hex 24)
```

**2. Connect your agent.** For Claude Code:

```bash
claude mcp add --transport http vigia https://<your-hub>/mcp --header "Authorization: Bearer <AGENT_TOKEN>"
```

Any MCP client that supports Streamable HTTP and a custom header works the same way (Cursor, Codex and others).

**3. Integrate a project.** In the project's repo, ask your agent:

> Integrate Vigía in this project: `https://<your-hub>/integrate.md`

**4. Ask what's failing.** *"What's failing in production?"* The agent calls `list_issues`, then `get_issue` on the one that matters, fixes it and calls `update_issue` to resolve it.

<details>
<summary>Deploy with Wrangler instead</summary>

```bash
git clone https://github.com/MatiasPC/vigia && cd vigia
npm i
npx wrangler d1 create vigia
cp wrangler.local.example.jsonc wrangler.local.jsonc   # paste the database id and your workers.dev URL
npm run gen-token                                       # writes vga_ and vgr_ tokens to ~/.config/vigia/
npx wrangler secret put AGENT_TOKEN --config wrangler.local.jsonc
npm run deploy                                          # applies migrations, then deploys
```

`wrangler.local.jsonc` is git-ignored. `AGENT_READ_TOKEN` (`vgr_...`) is optional: it can only read.

</details>

## What it does

- **Collects errors** from server code, edge functions, bots, crons and browser error screens. Each project has its own ingest token.
- **Groups them into issues** with a lifecycle (`open`, `resolved`, `ignored`). An issue that fails again after being resolved is flagged as a regression.
- **Talks to agents** through MCP tools that mirror a REST API. `update_issue` (admin token only) resolves, ignores or reopens an issue.
- **Triages with Claude.** A webhook can start a [Claude Code routine](https://code.claude.com/docs/en/routines) on each new error, with daily caps. The routine records a verdict (`real`, `noise` or `unclear`) with a token that can write nothing else.
- **Reports browser errors without a server.** A public browser key and one script tag (`v.js`) catch click handlers that throw and rejected `fetch` calls, static sites included, limited to the origins you allow.
- **Monitors uptime.** A per-minute cron checks the URLs you register, confirms failures with a retry, and opens and resolves an uptime issue.
- **Alerts agents.** Signed webhooks ([Standard Webhooks](https://www.standardwebhooks.com/)) push new, returning and spiking issues, monitor changes and budget alerts to an agent or bot, with caps and digests.
- **Reports its own usage.** `get_usage` shows today's counters against every limit, including a hub-wide daily event budget (`HUB_DAILY_EVENTS`, default 4500).
- **Cleans up after itself.** Events are kept for 14 days; issues and counters for 90.

The hub serves its own agent-facing docs:

| Path | What it is |
|---|---|
| `/integrate.md` | Integration guide your agent follows end to end |
| `/llms.txt` | Summary for language models |
| `/api/v1/openapi.json` | OpenAPI description of the REST API |
| `/snippets/reporter.ts` | Zero-dependency reporter for Node, Edge and Deno |

## Local development

```bash
npm i
cp .dev.vars.example .dev.vars   # then set AGENT_TOKEN to a token from the next command
npm run gen-token
npm run db:migrate:local
npm run dev                      # http://localhost:8787
npm test                         # runs inside the Workers runtime
```

## Stack

TypeScript on Cloudflare Workers with Hono and zod · D1 (SQLite) · Cron Triggers · MCP over Streamable HTTP at `/mcp` · vitest with `@cloudflare/vitest-plugin`.

## Security

See [SECURITY.md](SECURITY.md). Agent tokens are never printed by the scripts, and the deploy template's placeholder token is too short to be accepted, so a hub deployed without a real token refuses every agent request.

## License

MIT
