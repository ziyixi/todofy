# Newsletter reminders: the data they need

Branch: claude/project-thread-upz0os
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Todofy's recommendation says for each item what it is (something to do, an account notice, an appointment), a short
  name, the day and time a mail states, the mails it comes from and how old the newest of them is. The model reads
  numbered mails with the day each arrived; code derives the mail IDs and the age from its own list. All new fields are
  optional, so stored reports and older readers keep working.
- Parcels, orders and deliveries are left out.
- Older mails come back only when a stated date has not passed or somebody still waits for an answer.
- Personal MCP's `NewsletterBridge.context()` lists the open tasks of today and the next seven days that have a time or a
  real deadline; Todofy's hooks host serves it as `GET /api/newsletter/context` with the newsletter's existing credential.
- An edition may hand over `reminders`, the keys it showed; `day_brief` marks the same tasks and mails `in_newsletter`
  that day and tells the assistant not to repeat them.

## Next

- The engine half: choose the day's reminders by date, print them with code and hand the keys over. It needs this half
  live first, because an older Personal MCP refuses an edition with `reminders`.
- `agreements` is always empty until the assistant's records exist; whoever merges later connects
  `NewsletterBridge.context()` to them.

## Check

- The daily recommendation after the deployment has `kind` on every item and no item from an old mail without a reason.
- `GET /api/newsletter/context` answers 401 without the credential and 200 with it.
