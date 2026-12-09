# Pin the private restore check that rides out lost reads

Branch: claude/project-thread-z7oria
Status: merged
Archived: 2026-12-09

## Why

- The second restore check (2026-12-09 15:59Z) failed on one lost Job read through the Access tunnel after 67 minutes
  (`K3S,FAILURE,GET_TRANSPORT`), not on the restore itself.

## Done

- Pins the private fix: the poll reads every 15 s, keeps going through failed reads for up to ten minutes, and the
  final log read gets three tries.

## After release

- Dispatch one `restore-check`.
