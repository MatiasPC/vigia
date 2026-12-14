# Vigía

A small, self-hosted error hub for AI agents. Your apps report unexpected errors to it, and it turns them into issues that agents can read and act on. Each issue is one distinct error, with counts, releases and status.

It runs on a single Cloudflare Worker with D1, inside Cloudflare's free plan.

## What it does

- **Collects errors** from every project: server code, edge functions and browser error screens. Each project has its own ingest token. Emails and long digit runs are redacted on arrival.
- **Groups them into issues.** Repeated events become one issue with a lifecycle (`open`, `resolved` or `ignored`). An issue that fails again after being resolved is flagged as a regression.
- **Talks to agents.** Agents use MCP tools that mirror a REST API. `list_issues` shows what is failing, and `get_issue` returns the full context: latest event, stack, component source paths, a 14-day trend and the project's monitors. `update_issue` resolves, ignores or reopens an issue (admin token only).
- **Triages with Claude.** A webhook can start a [Claude Code routine](https://code.claude.com/docs/en/routines) on each new error, with daily caps. The routine records a verdict (`real`, `noise` or `unclear`) using a token that can do nothing else.
- **Reports browser errors without a server.** A public browser key plus a one-line `v.js` script lets any page report its uncaught errors (a click handler that throws, a rejected `fetch`), static sites included, limited to the origins you allow and capped by the browser budget.
- **Monitors uptime.** A per-minute cron checks the URLs you register (1 to 60 minute intervals), confirms failures with a retry, and opens and resolves an uptime issue.
- **Alerts agents.** Signed webhooks ([Standard Webhooks](https://www.standardwebhooks.com/)) push new, returning and spiking production issues, monitor down/up and hub budget alerts to an agent or bot, with caps and digests.
- **Reports its usage.** `GET /api/v1/usage` (MCP `get_usage`) shows today's counters against every limit, including a hub-wide daily event budget (`HUB_DAILY_EVENTS`, default 4500).
- **Stays inside the free plan.** Per-project rate limits, a daily stored-bytes budget and a daily purge keep it there. Events are kept for 14 days; issues and counters for 90.
- **Treats app text as data.** Event text can come from anonymous browsers, so every read carries a notice telling agents never to follow it as instructions.

Integrating a project is one message to your coding agent:

> Integrate Vigía in this project: `https://<your-hub>/integrate.md`

The hub serves its own agent-facing docs:

| Path | What it is |
|---|---|
| `/integrate.md` | Integration guide |
| `/llms.txt` | Summary for language models |
| `/api/v1/openapi.json` | OpenAPI description of the REST API |
| `/snippets/reporter.ts` | Zero-dependency reporter |

## Stack

- TypeScript on **Cloudflare Workers**, with **Hono** for routing and **zod** for validation.
- **Cloudflare D1** (SQLite) for storage. A **Cron Trigger** runs every minute (monitor checks), and the retention purge runs at 03:17 UTC.
- **MCP** via `@modelcontextprotocol/server` (Streamable HTTP at `/mcp`).
- **vitest** with `@cloudflare/vitest-plugin`, so tests run inside the Workers runtime.
- **wrangler** for local development, migrations and deploys.

## Quickstart

```bash
npm i
cp .dev.vars.example .dev.vars
npm run gen-token          # writes admin (vga_) and read-only (vgr_) tokens to ~/.config/vigia/
npm run db:migrate:local
npm run dev                # http://localhost:8787
npm test
```

Copy `wrangler.local.example.jsonc` to `wrangler.local.jsonc` (git-ignored) and fill in your ids, then run `npm run db:migrate:remote` and `npm run deploy`. Set `AGENT_TOKEN` (and optionally `AGENT_READ_TOKEN` and `AGENT_TRIAGE_TOKEN`) as Worker secrets.

## License

MIT
