# Home closes inbox items whose condition recovered

Branch: claude/ops-close-recovered
Status: merged
Updated: 2026-12-04
Archived: 2026-12-04

## Done

- An inbox item in `new`, `in_progress`, `needs_owner` or `fixed_pending_verify` whose condition has stayed away six
  hours (`RECOVERED_CLOSE_MS`, timed from the projection that saw it recover: evidence time `recovered`, shown as
  恢复于) closes with the reason `recovered`: Home's own `system` event in `dashboard/worker/src/items/machine.ts`, run by
  the projection (`items/project.ts`, `ItemStore.recoveredOpen`). HomeState's `recoveredClosable` keeps open a security
  item, an item the owner returned with a note, any item no full brief read has shown since it opened or turned
  critical, and everything without a valid policy. An owner's question (an object of its own) never closes this way. A
  return opens the item again with its own evidence.
- Home's bundle budget 275 to 285 KiB gzip (`dashboard/deploy/bundle-size.mjs` says why).
- Why: after the first scheduled rounds on 2026-12-03 the inbox kept the transitional Tasks and Todofy backup and
  second-copy items and a cleared `agent_missing` open with the owner, although nothing was left to do. The agent has
  no edge to close them, and the owner has none out of `new` or `in_progress`.
- Design doc §11 and the diagram; machine and projection tests.

## Remaining

None on this branch. The private round prompt version 3 (private #158, pinned here) stops escalating cleared items;
the owner's Duet round task takes it with one paste (private follow-up `ops-duet-round-prompt`).

## Merge order

Independent; the private prompt change can land before or after.

## Evidence

`//dashboard:check` 107/107 and `//handoff:check` locally before the merge; branch `CI gate` before the merge.

## After release

The next Home tick closes the cleared items older than six hours; check Home's 事项 page lists none of them as open.
