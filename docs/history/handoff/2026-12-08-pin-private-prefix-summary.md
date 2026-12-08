# Pin the private store summary read off the store lock

Branch: claude/project-thread-6dpc9w
Status: merged
Archived: 2026-12-08

## Done

- Pinned the `private` gitlink to the private commit (`ff95e0d`) whose data service builds its periodic store
  summary on a separate read-only connection, outside the store's write lock. The summary used to be rebuilt under
  that lock every five minutes for about 8.5 s, which stalled the private console's status reads and any job waiting
  to write. Callers now get the cached summary at once while one background refresh runs. Details stay in the
  private repository's archived handoff.

## Verification

- The private shards of this PR's `CI and deploy` run build and test the pinned private sources.
- After release, the private console's status read should answer in about a second on every call, including the
  first after five idle minutes.
