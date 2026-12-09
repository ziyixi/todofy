# Pin the private fix that keeps Home's private catalogue within one Worker secret

Branch: claude/project-thread-z7oria
Status: merged
Archived: 2026-12-09

## Done

- Private pin `558ede9`: the private application's backup health joins its existing collection freshness probe
  instead of a separate Home entry, so the private catalogue (5099 bytes) fits Home's one Worker secret (5 KB) again.
  The private lane's Home deploy of 2026-12-09 13:33Z had stopped at `PRIVATE_CATALOG_INVALID` (5527 bytes).
- A private test now bounds the written catalogue's size, so an overflow fails CI instead of the lane.

## After release

- The private lane deploys Home again and settles green.
- About 20 bytes of room are left: one more private Home entry needs Home to accept a larger catalogue first.
