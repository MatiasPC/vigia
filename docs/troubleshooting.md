# Troubleshooting

Use this guide alongside [installation](installation.md) and [notifications](notifications.md). Confirm the deployed hub URL and project before changing credentials or retrying an action.

## Deploy or local setup fails

- Confirm you are using the Node version listed in [installation](installation.md), then run `npm ci` from the repository root.
- Check that Wrangler is authenticated to the intended Cloudflare account and that the D1 database ID in `wrangler.local.jsonc` matches the database you created.
- Apply the documented migrations before deploying. Inspect the command output for migration or deployment errors.
- Keep `wrangler.local.jsonc` and `.dev.vars` local and ignored by git. If a token was committed or exposed, rotate it.
- Set `PUBLIC_URL` to the deployed HTTPS Worker URL. If cron-generated links point to `vigia.invalid`, correct `PUBLIC_URL` and redeploy.
- The Deploy button targets `main`. Before the current changes are merged, it may deploy an older version; use the branch's manual installation steps instead.

## Agent cannot connect

- Check that the URL ends in `/mcp`, the hub is reachable, and the `Authorization: Bearer ...` header contains the intended token.
- Use an admin `vga_` token for project setup and changes. A read-only `vgr_` token cannot create projects or update issue status. A `vgt_` token is for recording triage verdicts and does not grant general admin access.
- Reconnect after rotating a token, and ensure the agent's MCP configuration has no stray quotes or whitespace in the URL or header.
- Test the hub independently at `/health`. If health succeeds but MCP fails, inspect the Worker logs for the failing request.

## Project events do not appear

- Confirm the application's ingest token belongs to the intended project and that the application can reach the hub URL.
- Check the reporter's response and Worker logs. Verify that the project's environment and service/component names match the integration configuration.
- Trigger a safe test event and look for its issue in `list_issues`. Browser reports also require an allowed origin and a valid public browser key.
- Review rate limits and the daily event budget with `get_usage`. Events can be rejected when a limit is reached.

## Scheduled checks or links use the wrong host

Set `PUBLIC_URL` to the deployed HTTPS URL in Wrangler configuration and redeploy. Check the monitor URL separately: `PUBLIC_URL` controls Vigía's generated links, not the URL being monitored.

## Notification email is missing

Email is optional and depends on external Claude Code and Gmail configuration. Follow [the notification guide](notifications.md) to check task access, triage state, Gmail permissions and the actual mailbox. A successful task start alone does not confirm delivery.

## Still stuck

Review the deployed hub's `/llms.txt`, relevant Cloudflare Worker logs, and [SECURITY.md](../SECURITY.md) for safe vulnerability reporting. Do not include tokens, customer data or unredacted event payloads in a public issue.

## Webhook test returns 404

Run `test_webhook` from the hub before relying on a receiver. In our test,
a second Worker on the same workers.dev subdomain returned 404 to the hub
even though the receiver was reachable externally. Check the receiver path
and routing. Try a separate HTTPS origin, repeat the test and verify the
signature at the receiver. An external browser check alone misses this case.
