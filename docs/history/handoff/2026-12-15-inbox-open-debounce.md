# Home opens an inbox item only once its condition persisted

Branch: claude/project-thread-ia0nod
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `dashboard/worker/src/items/project.ts`: a condition without an open item (a new identity, or the return of a
  closed item whose condition had recovered) opens it only once the policy's number of later ticks saw it again.
  Only ticks count, each once (a refresh may read again what the tick read: `runDigest` passes `tick` when it runs
  with its own time as the last tick's). Sightings add up while each comes within the policy's window of the one
  before, so a condition that keeps coming back still opens its item; only a single blip never does. A new item's
  `first_seen` is its first sighting. A closed item whose condition is still present opens at once on a changed
  signature, and harmless verdicts reopen as before. The projection counts the waiting ones as `held` (logged).
- `dashboard/worker/src/items/store.ts`: the sightings live in the `state` document `item_sightings` (at most 256,
  newest kept; a damaged document reads as none). `create` takes the first sighting time.
- `dashboard/worker/src/ops-policy.ts`: the policy section's optional `debounce` (`checks`, `window_hours`, `codes`
  by source with `*` for the public registry's apps after their own), closed and bounded like the rest, its sources
  cross-checked like the rules'; `inboxPolicy` gives `openAfter(source, code)` and `sighting_window_ms`. A policy
  without it, and no valid policy, open every item at its first sighting, as before.
- `projectItems` takes `{ closable, tick }` instead of a fifth positional argument (max-params).
- Tests: `test/items-debounce.test.ts` (projection, policy parsing, HomeState ticks); `items-store.test.ts`
  compares projection counts through one helper. `dashboard/docs/design.md` §3, §11 and §13.
- The private pin carries the policy's values and the generator's checks (tracked in the private repository's
  handoff): one later tick for every code within six hours, Home's own conditions from its own state and
  `tick_stale` (seen only while no tick runs) at once.

## Remaining

- None on this branch; squash-merge once branch `CI gate` passes on the merged private commit.

## Merge order

1. Private PR merged to private `main` first; re-pin the gitlink to its merge commit.
2. Branch `CI gate` green, then squash-merge here.

## Evidence

- Local vitest: all 51 worker unit test files pass (864 tests); `tsc --noEmit`, ESLint and Prettier clean on the
  changed files.
- The private branch's compiled policy, parsed by Home's `parseOpsPolicy` with the private registration, gives one
  later tick by default and none for `tick_stale` and Home's own guardrail codes.

## After release

- The first Home release with the private pin shows no `ops_policy_invalid` item.
- A condition that a tick sees and the next finds gone (such as a failed reconcile run followed by a passing one)
  opens no item; one that lasts two ticks opens it with its first sighting as `first_seen`.
