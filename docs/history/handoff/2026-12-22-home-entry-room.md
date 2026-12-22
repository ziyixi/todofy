# Room for more apps in Home

Branch: claude/project-thread-qd3ply
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The private registration takes 16 entries instead of 8 (`PRIVATE_CATALOG_ENTRIES_MAX`), with one Worker, three
  resources and three capability reports for each. A tick may make 80 outbound calls and an owner refresh 48, so the
  public registry keeps room for all of them.
- Calls into other Workers stay at 30 for one tick, Cloudflare's own bound being 32. The status reads and every
  `setGuard` always fit; the canary and one service's `listSettings` take what is left and otherwise wait for the next
  tick (`roomAfterGuard`, `dashboard/worker/src/registry.ts`). Four more apps with an Ops entry fit instead of one
  ([limits](../../../dashboard/docs/limits.md#3-executable-resource-bounds)).

## Remaining

- None. After four more apps with an Ops entry the status reads have to be split over two invocations; the registry
  test fails before that.

## Evidence

- Home's Worker suites pass locally, with a test that a registration of 16 entries is taken and one of 17 is refused.

## After the release

- Home's next tick runs its canary step and reads every status as before.
