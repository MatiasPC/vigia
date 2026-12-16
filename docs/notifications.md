# Get an incident by email

Vigía works without email. This optional setup uses a Claude Code cloud task
to triage incidents and a Gmail connector to send mail. The Worker itself
does not send mail. Start with an isolated hub, project and mailbox.

## Set up the receiver

1. Check [Claude Code cloud task access, API triggers and usage](https://code.claude.com/docs/en/routines).
   You need a Claude account with API-triggered tasks enabled, available
   usage and a Gmail connection authorized to send unattended mail. Verify
   the send action is available to the task. Draft-only access is insufficient.
   Runs can consume paid usage even for noise and tests.
2. Create a project named `mail-demo` with `create_project`. Save its
   ingest token separately. Set PUBLIC_URL on the demo Worker to its HTTPS
   origin. Generate a triage token with `npm run gen-token -- --triage`.
   Install the resulting agent-triage-token.new as the AGENT_TRIAGE_TOKEN
   Worker secret on this demo hub only. In the task environment use a network
   secret to inject the same value as `Authorization: Bearer <triage token>`
   only for that exact host. Restrict outbound access to the hub. A triage
   token reads all projects and can mark noise, so isolate the demo.
3. Copy [the task prompt](../examples/email/routine.md) into an API-triggered
   task. Replace the trusted origin, project and fixed recipient. No source
   repository is needed. Set no recurring schedule. Generate the trigger
   token and copy the Fire URL. Keep the token out of prompts and Git.
4. As hub admin, POST this JSON to `/api/v1/webhooks` over HTTPS using a
   client with private secret substitution. Replace both placeholders locally.
   The trigger token is stored in D1. Limit access to the database.

```json
{
  "url": "https://api.anthropic.com/v1/claude_code/routines/trig_EXAMPLE/fire",
  "format": "claude-routine",
  "token": "<trigger token>",
  "project": "mail-demo",
  "events": ["issue.new", "issue.regressed", "issue.escalated", "monitor.down"],
  "daily_caps": { "issues": 10, "monitors": 5 }
}
```

Keep the webhook ID. Existing subscriptions retain their original events.
To add escalation, record the original settings and delivery history, then
replace the subscription using the expanded list during a quiet interval.
Avoid overlapping receivers. To pause, disable the task trigger. Deleting
the webhook also deletes its delivery log. Rotate the trigger token if exposed.

## Verify each hop

1. Call `test_webhook` with the ID. Check `list_webhooks` and the task run.
   This starts a session without an incident email. A 2xx confirms acceptance.
2. Use Node 24.2+ with VIGIA_DEMO_URL and VIGIA_DEMO_TOKEN loaded from a
   private environment. The [sample app](../examples/email/demo.mjs) labels
   synthetic failures as production. Use only a fresh isolated project.
   Run one scenario at a time and wait for the verdict before continuing.

   | Command | Expected outcome |
   | --- | --- |
   | `node examples/email/demo.mjs failure` | New checkout issue, real, one email |
   | `node examples/email/demo.mjs noise` | Separate preview issue, noise, no email |
   | `node examples/email/demo.mjs critical` | Same checkout ID, fresh triage, one critical email |
   | Repeat critical | No additional escalation or email |

3. Confirm each event with `list_events` and release `demo-a`. Match the
   issue ID from `list_issues` to the run and the subject in the recipient
   inbox. Record UTC ingestion, webhook and inbox times plus the ID. Check
   spam and sent mail. A run marked successful is insufficient evidence.
   After the trial remove the demo subscription and revoke test credentials.

## Locate a missing email

| Last observation | Check next |
| --- | --- |
| No event | Confirm the target origin, ingest token, HTTP 202 and hub budget. |
| Event only | Check exact environment production, severity error or critical, open status, existing fingerprint and subscriptions. |
| No webhook | Collection still works. Register the receiver above. |
| Skipped or failed | Inspect GET /api/v1/webhooks/{id}/deliveries as admin. Check UTC caps, project scope, trigger token and task access. |
| Accepted without email | Inspect task history, pending triage, verdict and Gmail permissions. Noise is filtered and can mute an open issue for 14 days. |
| Sent without receipt | Verify the saved recipient, spam folder and provider delivery status. |

Routine requests time out after 15 seconds and are never automatically
retried. Standard webhooks can retry once on network errors, timeout or 5xx
when budget allows. Check the run and sent folder before manual recovery.
For missed runs, inspect pending issues and run triage manually. If a verdict
was saved before mail failed, review that ID directly and resend only after
checking for duplicates. A pending-only query will miss it.
