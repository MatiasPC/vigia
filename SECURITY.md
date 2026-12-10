# Security

Vigía is a small self-hosted error hub. Report security problems privately to the repository owner rather than in a public issue.

## Accepted risk: public browser keys

A browser key (`vgb_...`) is public by design: it sits in the page source next to the `v.js` tag. It only works from its allowed origins and can only report errors, but a non-browser client can send any `Origin` header, so someone who copies the key can spoof an allowed origin and spend the account's requests and the project's browser budget. We accept this risk.

Mitigations:

- a per-project browser budget (300 events a day, 20 a minute) and a cap of 30 new issues a day;
- the hub-wide daily event budget;
- `v.js` pauses itself for an hour (`x-vigia-pause`, stored in localStorage `vigia-pause`) after a 403 or 429, so well-behaved pages stop sending.

Fix for abuse: call `revoke_browser_key` (it stops being accepted within a minute), then create a new key with `create_browser_key` and update the script tag.
