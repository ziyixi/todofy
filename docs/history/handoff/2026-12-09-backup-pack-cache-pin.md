# Pin the private fix that keeps the off-site pack cache across restarts

Branch: claude/project-thread-h3l32y
Status: merged
Archived: 2026-12-09

## Why

- The private application's hourly off-site checkpoints stopped every weekday afternoon with
  `STORAGE_RATE_LIMITED`: its 8,000-request daily Storage budget was spent. Each restart of its collector (each
  private release) read every off-site pack again (~800 requests, ~7 GB) because its local pack cache outgrew the
  bound it was loaded under.

## Done

- Pins the private fix: the local pack caches get their own bound, the cache file is read once per process, and
  content-free warnings name an unreadable cache and packs read again.

## After release

- The first checkpoint after the release may read packs the previous process never cached, once. After that the
  private namespace's Storage GETs drop to a handful a day outside restore checks.
