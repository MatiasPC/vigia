# Vigía

**Find out when production breaks before your customers have to tell you.**

Send exceptions to one Cloudflare Worker. Vigía groups them in D1 and
alerts a receiver when an issue appears, escalates or returns. Ask your
coding agent to investigate over MCP, review its fix and verify the
deployed change before resolving the issue.

[![CI](https://github.com/MatiasPC/vigia/actions/workflows/ci.yml/badge.svg?branch=codex%2Fvigia-beta-final)](https://github.com/MatiasPC/vigia/actions/workflows/ci.yml)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MatiasPC/vigia)

![Vigía collects app errors and makes issues available to coding agents over MCP.](docs/media/architecture.svg)

## First setup

### Set up the hub once

1. Deploy Vigía to your Cloudflare account using the [Deploy to Cloudflare button](https://deploy.workers.cloudflare.com/?url=https://github.com/MatiasPC/vigia). **Before this change is merged, the button still deploys the `main` branch**, which may not include this guide's setup flow. For the current branch, follow [manual installation](docs/installation.md).
2. Configure a strong `AGENT_TOKEN` for agent administration. Generate one with `npm run gen-token` or `echo vga_$(openssl rand -hex 24)`. Store it in a password manager or secret store.
3. Connect the deployed hub to your coding agent using the instructions in [installation](docs/installation.md). Use a read token (`vgr_`) for read-only access where possible. Admin access can change issue state and configuration.
4. Check the hub's `/health` endpoint and confirm your agent can call `list_projects` over MCP.

### Add each project

In each application repository, ask your agent:

> Integrate Vigía in this project: `https://<your-hub>/integrate.md`

The agent can inspect the project, add the reporter and propose appropriate error hooks. Review the changes, configure the project's ingest token, and send a test event. Confirm the resulting issue appears in Vigía before relying on it.

Email notifications are optional and require separate Claude Code and Gmail configuration. Follow [the notification guide](docs/notifications.md). Verify a test email in the recipient mailbox before treating mail delivery as configured.

For setup problems, see [troubleshooting](docs/troubleshooting.md). For API and MCP details, the deployed hub serves `/llms.txt` and `/integrate.md`.

## One incident, from inbox to code

Example mail from an isolated checkout demo, with a shortened ID

> **[Vigía] shop · critical · iss_demo**
>
> Checkout could not save the order after payment. Production · api/checkout · release qa-b. Check the order write before retrying payment.

Ask your agent *“What failed in checkout?”* It can call `list_issues`
with `{"project":"shop","since":"24h"}`, then `get_issue` with the returned ID.
An example answer follows.

> One open regression in api/checkout. The latest failure is in qa-b.
> The stack points to saveOrder in src/checkout.ts.

See [how data flows through the hub](docs/architecture.md). Connected agents
and webhook receivers can process data outside your Cloudflare account.

## What Vigía does

- Receives errors from server applications, edge functions, scheduled jobs and browser clients.
- Groups events into issues with `open`, `resolved` and `ignored` states. A later failure after resolution can mark an issue as a regression.
- Exposes project, event, issue and monitor operations through MCP and a REST API.
- Checks configured URLs on a schedule and reports confirmed uptime failures.
- Optionally sends signed webhooks or starts a Claude Code routine for triage. Third-party services receive the data described in their configuration. Review those destinations and permissions.
- Retains events for 14 days and issues and counters for 90 days. Cloudflare, agent, email and other provider usage may incur costs under their current plans and limits. Check provider dashboards and Vigía's `get_usage` rather than assuming a fixed price.

Vigía is designed as a compact self-hosted error hub. It is not a substitute for reviewing code, incident response, backups or security monitoring, and rate limits or redaction can affect what is recorded.

## Development

See [manual installation](docs/installation.md) for local setup and verification. Vigía uses TypeScript, Cloudflare Workers, Hono, D1, Cron Triggers and MCP over Streamable HTTP.

## Security

Read [SECURITY.md](SECURITY.md) before deploying or reporting a vulnerability.

## License

MIT
