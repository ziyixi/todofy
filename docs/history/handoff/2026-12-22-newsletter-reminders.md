# Newsletter reminders chosen by date

Branch: claude/project-thread-upz0os
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `reminders.py` picks the day's reminders with plain date rules from two reads through Todofy's hooks host: the report's
  items and the owner's dated tasks. No model sees the titles; either source may be missing and the block says which.
- An appointment shows on its day, a deadline the day before and on the day, an undated item only while its mail is new,
  account notices on one line, and the rest of the week under 「接下来几天」.
- A mail and the task made from it are one reminder. Keys the owner muted are left out.
- The keys an edition showed are stored beside it (`edition_reminders`) and handed to the assistant after delivery, so the
  morning brief does not repeat them.
- The packaged fallback template lost its dark colors too; the mail is light only.
- The wording rules in `personal.py` now only judge an item whose kind the report does not say.

## Merge order

After the data half (`2026-12-22-newsletter-reminder-data.md`) is live: an older Personal MCP refuses an edition that
carries `reminders`.

## Check

- The next edition's personal block has today's timed items, at most one line of account notices and nothing from an old
  mail without a date; the engine log has no `reminder_context_unavailable` and no `reader_headlines_refused`.
