# Money hand-overs with spending that has no category

Branch: claude/project-thread-w66otz
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

Filling the ledger's history showed two kinds of days that a hand-over could never bring in:

- The finance app's total of the spending passes over spending without a category, though the rows come with it. The money
  app took totals with or without excluded categories only and refused such days with `spending_differs`. It now takes
  spending without a category counted or left out, still one reading for both totals (`totalsProblem` in
  `money/worker/src/ledger.ts`). The daily hand-over would have met this too, on the first such day.
- An account that is no longer linked comes without a name. Personal MCP asked for one; it now says that there is none, as
  it does for a merchant.

Some account names hold non-breaking spaces or characters the finance app could not read. Personal MCP now writes one plain
space for each run of them, so that an account keeps one name whoever copied it.

The page goes on counting spending without a category, under a name of its own, so its spending can be larger than the
finance app's own number ([design](../../../money/docs/design.md)).
