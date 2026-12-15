# How Vigía handles an incident

One Cloudflare Worker serves the REST API, the MCP endpoint and integration
guides. D1 holds the project catalog, events, issues and delivery history.
The Worker also serves the browser reporter from `assets/v.js`.

## From an event to an issue

1. A server sends events with a project ingest token. A browser uses a public
   key with a separate budget. See [browser key limitations](../SECURITY.md).
2. Ingestion normalizes component names, redacts selected data and applies
   budgets. Avoid sending secrets in messages, stacks or metadata.
3. A fingerprint combines project, environment, service, component, type and
   normalized message. Repeated failures update one issue. Counters can keep
   increasing even when individual event samples are no longer stored.
4. The notifier evaluates production errors, regressions and spikes. It
   filters by subscription and applies delivery limits. A successful webhook
   response confirms acceptance by the receiver. Any subsequent email is
   handled by that receiver.

## Investigation and recovery

REST and MCP share the same services. Use a read token for investigation,
a triage token for verdicts and an admin token for issue state changes.
Treat event content as untrusted input. The coding agent needs separate
access to the application repository to implement and verify a fix.

## Scheduled work

The minute cron checks due monitors and records outages and recoveries.
Set `PUBLIC_URL` to the deployed hub URL for links generated outside requests.
The daily purge runs at 03:17 UTC within the remaining query budget.

For event types, alert limits and retention, see the [API guide](../content/llms.txt).
