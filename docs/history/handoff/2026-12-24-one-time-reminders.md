# Reminders that come once, in the assistant's registry

Branch: claude/project-thread-99t7bd
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

"Remind me in three days at nine" had no place in the registry: every task there comes again by its cron. Such a reminder
lived in the assistant's own scheduler, unseen, and was lost when that was cleared or the assistant changed.

## Changes

- `schedule_set` takes `at`, one time in UTC, in place of `cron`. A name is enough; the reminder ends by itself.
- `alarms` names an alarm with a `date` for it, and one more two hours later where no other alarm of its channel rings
  within six hours. It leaves out what has rung.
- `schedule_next` hands a reminder out before the other tasks of its channel, and says when it is late.
- `schedule_sync` neither stops nor changes a reminder. It goes along when the assistant changes, without a trial, and
  `assistant_take_over` answers with the alarms. Only the assistant in charge may set one.
- `scheduled_tasks.once_at`, backup schema 15; an older registry gets the column when it is opened.
- What it is and how it behaves: [a reminder](../../../personal-mcp/docs/assistant-records.md#a-reminder).

## Evidence

- `personal-mcp/worker/test/reminders.test.ts`, through the tools on synthetic data: told once (its own alarm, the make-up
  alarm and a start by name afterwards start nothing), told late, cut off, missed, moved, called off, set again, a reused
  key, a full registry, a switch of assistants, and an older registry.
- Simulated weeks with two channels, alarms up to five minutes early or late, runs rejected or cut off and a change of
  assistant, about 2,900 reminders: none came late without a word, one was told again only after a run was cut off, and
  the only one lost had both of its runs cut off.
- `//personal-mcp:check`, `//dashboard/web:check` and `//tools/rebuild-drill:drill`.

## After release

The first reminder the owner asks for shows on Home under 一次性提醒, before and after its time. Never call `schedule_next` to
look: it starts a real task.
