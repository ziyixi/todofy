# Brief, mail and connected reads

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: personal-mcp, todofy, dashboard, mail-hero, mailsort, recall, tasks
Check: owner: check a normal brief, the quiet path, and the next intake and backup cycles

## Brief and mail

- Refresh the connector catalog and current assistant instructions. Confirm `day_brief`, `plan_set_bet` and
  `mail_dismiss` are available. A full `day_brief` returns every section with no unavailable source. Light mode
  returns `none` when nothing needs attention. Routine weeks add no action notice. The morning brief groups mail
  without asking about each message.
- Check `needs_action` on a normal list and compare `needs_action_only` with the count. Receipts, promotions and
  orders ending a sentence or line with “无需操作。” should drop out. Dismissal leaves the summary readable.
  Observe automatic dismissal after 72 hours, allowing for batches of 100. Report a false dismissal by event ID
  alone. Check the trend over a week.

## Intake and sorting

- On Home, check trusted, untrusted, unverified and rejected counts and the age of the last mail. Forwarded mail
  should count as trusted. For a mismatch, check the envelope against the configured owner aliases privately.
  After a 36-hour gap, only saved mail should clear `inbound_silent`. A synthetic probe cannot clear it.
- Check truncation above 48 KiB and host-only link labels in summaries. Mail tasks retain their footer and no
  clickable links. A listed sign-in alert stays in the Inbox with its label. A saved sorting prompt keeps its
  text and `prompt_changed` appears for seven days.

## Connected reads and recovery

- Verify `tasks_list` or `plan_get` through the connector with no Tasks error in `connection_status`.
- Compare the next backup manifest with `SCHEMA_VERSION` in `personal-mcp/worker/src/backup.ts`. It must omit
  subscriptions and deliveries. Confirm the monthly restore drill succeeds.
- Check Recall's release probe with export routes off, no export token control in Settings, and installation of
  the next extension release after verifying its ZIP attestations. Verify Access sign-in on affected applications.
