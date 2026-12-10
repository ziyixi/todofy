# Home's public registry keeps room for the largest private catalogue

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `PRIVATE_CATALOG_ENTRIES_MAX` (8) names the bound Home's private catalogue parser already held. Home's registry test
  keeps the public registry's refresh and tick at least that many calls below `MAX_OUTBOUND_PER_REFRESH` and
  `MAX_OUTBOUND_PER_TICK` (one probe per private entry), instead of room for six probes in a refresh only. A public
  change that would push the largest accepted private catalogue over budget now fails the public test, not only the
  private gate's registry check (as a new app did at the old 45/24 bounds).

## Checks

- Local: Bazel `registry_test`, `private-catalog_test`, `lint`; `docs_audit.py`.
