# The unused outbox of Watch's own notices is dropped

Branch: claude/project-thread-vk74dy
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

What [Watch makes no tasks any more](2026-12-24-watch-notice-path-removed.md) left open.

## Changes

- `watch/worker/src/store.ts`, schema version 11: the table `intents` and the index `notifications_pending` go. The table
  held receipts of notices already sent (ID, day, state, code), which were kept for 30 days. A backup that still has it
  restores without it (`retiredTables`).
- `RETIRED_BINDINGS` in `tools/cloud-release/control.py` is empty again: Watch runs without the binding `TASKS`.
- The private repository's rules for a repair lose the one for `notify_unsettled`, a signal nobody raises any more.

## Evidence

- Merged only after the release of the change before it was seen live and its reconcile had passed.
- `watch/worker/test/store.test.ts` upgrades a store of version 10 that still holds the table and the index.
