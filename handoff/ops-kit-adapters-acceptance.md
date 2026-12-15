# ops-kit adapters: after release

Branch: none
Status: follow-up
Updated: 2026-12-15
Area: ops, mailsort, watch, recall, personal-mcp
Check: actions: personal-cloud-reconcile.yml since=2026-12-16 branch=main event=schedule

## Remaining

- The move of the backup_now host, the runOp/getOpRun answers and the status writer into `packages/ops-kit`
  ([archive](../docs/history/handoff/2026-12-15-ops-kit-adapters.md)) releases every ops-kit user. After the merge,
  the first scheduled reconcile on `main` that succeeds compares every Worker with its desired configuration.
- Home's next sweeps should show Mailsort, Watch and Recall status unchanged (same signals, counters and a normal
  guard, Watch's shed still deferring its two jobs) and `backup_now` runs answered as before; nothing new to approve.
