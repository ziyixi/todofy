# Newsletter: keep dated reminders until their day, and widen account changes

Branch: claude/project-thread-upz0os
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Why

The issue of 2026-12-22 had an empty reminder block. A task planned for that day was not passed on (fixed before). Of the
mail, three account notices were left out because the prompt only knew logins, tokens, authorisations and payment data.
Nothing else was dated within the week.

## Done

- Todofy's daily list (`todofy/worker/ai/daily-picks.prompt`): an account change now also is an asset transfer, money
  leaving an account, and an account or subscription opened or cancelled. Deposits, recurring investments,
  trades, interest and receipts stay out. A cancelled subscription with a stated last day is a dated event.
- Todofy reads the mails behind the last list's dated items again until their day. Before, a confirmed appointment was
  forgotten once its mail left the pending list, so it could be missing on its own morning.
- Newsletter: a bill or form from an older mail is not repeated in the coming days, only the day before and on the day.
  When the coming week has nothing, the list names up to two of the owner's deadlines or appointments of the week after.
- Personal MCP passes the dated tasks of two weeks instead of one.

## Merge order

None: an older engine ignores tasks beyond its week.

## Check

- After the release, compute Todofy's list once and read it: the account changes are there, deposits and trades are not.
- The issue of 2026-12-23 is sent once and its block holds what is dated for that day.
