# Home handles an error by its card, and calls the repair run for the rest

Branch: claude/project-thread-dgfg7t
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

Home sorted what went wrong by hand-written rules in the private policy, two rounds a day of the owner's assistant proposed
fix plans, and a daily run repaired the approved ones. Most items waited for an approval the owner could not judge, an error
without a rule waited for a person, and nothing told what the owner was missing.

## Changes

- An item is one of Home's six states and has one handler: Home, the repair run or the owner
  ([Home design §11](../../../dashboard/docs/design.md)). By its card Home waits, lets an error that passes by itself pass, joins
  an error behind its cause, and runs a ready operation at most twice in 30 days. A thing that never worked is no error.
- Everything else goes to the repair run (`/ops`): `ops_fix_list` hands out tickets with a lock, `ops_fix_report` ends one as
  merged, explained, failed or a question for the owner. An error that came back three times in 30 days is a ticket for its
  root cause. A code without a card is a ticket to write it.
- The owner decides five things only: money, wider access, deleting data, a login, a step only they can take. A yes to wider
  access or to deleting takes the passkey on Home; the rest can be told to the assistant.
- Guarded code needs another Claude's review instead of the owner's approval
  ([Repairs without the owner](../../ci-cd.md#repairs-without-the-owner)). The private gate checks it.
- `ops_brief` answers what is missing now, what was repaired and what is asked. Home's page shows the same.
- Gone: rounds, leases, windows, fix plans, approvals, decision tokens, `needs_owner`, `approved_pending_fix`, the policy's rules
  and loops, and their tools (`ops_checkin`, `ops_run`, `ops_item_update`, `ops_selftest`), rpcs and pages.
- The store moves to schema 9: an old item starts again as new; a restored older backup does too.

## Evidence

- Unit tests of the states, the rules, the tickets, the calls and the move of an old store; workerd tests of the ways an item
  goes from the first sighting to its end; a fault test where nobody answers the wake; page checks in Chromium at both widths.

## Left open

- The policy still carries fields Home ignores. The private repository drops them once this release is live, with the prompts
  that spoke of rounds and plans; then the parser stops accepting them.
- The apps still give a severity of their own. The next change takes it from the card.
- What to look at once it runs is in
  [ops-automation-live-checks.md](../../../handoff/ops-automation-live-checks.md).
