# Release notes

## 0.1.0 beta candidate

- Track grouped errors, uptime incidents and regressions through REST and MCP.
- Receive a signed `issue.escalated` alert when an open production issue
  reaches a new maximum of error or critical. A previous verdict becomes
  pending for review. Existing webhook subscriptions remain unchanged.
- Follow the [installation guide](docs/installation.md) and
  [optional email walkthrough](docs/notifications.md).

### Upgrade and limitations

Apply migrations through 0009 before deploying. Check `PUBLIC_URL` and
review existing webhook filters. Alerts have budgets and delivery limits.
Check failed deliveries manually. Email requires an external receiver.
A successful trigger alone cannot confirm mailbox delivery.
