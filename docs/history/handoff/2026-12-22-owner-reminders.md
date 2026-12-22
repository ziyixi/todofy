# Reminders for the owner through one shared outbox

Branch: claude/project-thread-zsgia4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The second feature an application includes instead of writing it: putting a reminder into Tasks, never lost and never
twice.

## Done

- `packages/notify-kit`: the frozen task, the outbox table, sending with its retries and limits, the status part, the
  clean-up and what a restore does with unsent rows. It imports nothing of Cloudflare's. README: how to use it.
- Watch uses it for its daily digest and urgent changes. Its table and its migration are unchanged; 317 source lines are
  deleted and 37 written.
- Tasks no longer lists the applications that may leave a task. A caller's `source` is a name in one format, stored with
  every task, with its own daily limit as before. Only a Worker of this account can hold that binding, and
  `ops_bindings.py` refuses a binding whose `source` is not its own Worker's name. Migration 0014 replaces the list in
  the table's check and keeps every row.

## Choices

- The plugin reaches Tasks only. No application writes into the morning brief's inbox, so nothing is shared there yet.
- `packages/notify-kit` is visible to everyone (four labels in `visibility_baseline.json`): any service may bring it in,
  the private repository's too.

## Evidence

Every test of the package, Watch and Tasks passes locally, the ones in workerd included; migration 0014 is tested with
rows of the old table.

## After release

- Migration 0014 is applied and Tasks answers.
- Watch's next daily digest (14:00 UTC) becomes one task, and Home shows no `notify_unsettled` for Watch.

## Remaining

On a later branch: this package declared as a plugin of the service framework, with a fault test while Tasks is silent.
