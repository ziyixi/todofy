# Home: a fallback mail when nobody reads the brief

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-07

## Done

- Why: Duet is the only reader of Home's brief, and Home sends nothing anywhere, so a stopped Duet went unnoticed.
- `dashboard/worker/src/alert-mail.ts` (design §5.6): after the digest, each tick checks `brief_unread_long` (the
  policy's unread threshold, judged like the brief), `agent_missing`, and open critical items two hours old with no
  brief read since; when one is new it makes one Resend call to `ACCESS_OWNER`. One mail per condition (per item) per
  24 hours while it holds, at most three attempts per UTC day, codes, ids, counts and times only, security items as a
  count. State in the `alert_mail` document, written only on change; outcome in the tick log line.
- Budget: `ALERT_MAIL_CALLS_PER_TICK` = 1 in `outboundPerTick()` (39 -> 40, within 45).
- Configuration: optional Worker secrets `ALERT_MAIL_API_KEY` and `ALERT_MAIL_FROM` from the GitHub environment
  secrets `DASHBOARD_ALERT_MAIL_API_KEY` and `DASHBOARD_ALERT_MAIL_FROM` (both or neither; `deploy/deploy-vars.mjs`,
  the release action and workflow, `app.toml`, regenerated secret manifests and `drift-desired.json`, the drift
  generator's placeholder). Without them Home sends nothing (`not_configured`).
- Docs: design §5.5/§5.6, setup, wrangler.toml header.
- Tests: `test/alert-mail.test.ts` (configuration, conditions, once a day, recovery, failures and the daily cap,
  content), `registry.test.ts` (40 calls), `deploy/test/deploy-vars.test.mjs`. Local tsc, eslint, unit tests and the
  workflow script tests pass.

## Remaining

- The owner's setup and the first live mail are in `handoff/home-fallback-mail-acceptance.md`.
- The tick runs the mail step guarded: an exception (an unreadable inbox) logs `alert_mail` `exception` and the
  tick goes on.


