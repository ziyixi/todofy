# Home warns before the private registration reaches its bound

Branch: claude/project-thread-qd3ply
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- From 75% of the 32 KiB Home opens its own item `dashboard`/`private_catalog_near_limit` with the `percent` in use
  (`dashboard/worker/src/catalog-size.ts`), so there is time to move a list out before a release is refused with
  `PRIVATE_CATALOG_TOO_LARGE` ([setup](../../../dashboard/docs/setup.md)). The rule for the code is private and was
  pinned before this change.

## Remaining

- None.

## Evidence

- Home's Worker and web suites and the private inventory check on the pinned commit pass locally.

## After the release

- Home shows no such item: the registration is well below the mark.
