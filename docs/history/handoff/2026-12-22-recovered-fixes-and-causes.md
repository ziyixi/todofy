# Approved fixes whose problem went away, and the website relay's causes

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Home closes an item in `approved_pending_fix` like the other open ones once its condition has stayed away six hours
  (`dashboard/worker/src/items/machine.ts` `recovered`, `state-tick.ts` `recoveredClosable`), but not while a fix run
  holds its lock. From the recovery on no fix run is handed it and the brief does not count it as waiting
  (`items/schema.ts` `fixOutlived`). Two such items had taken the places of real faults for 19 and 29 hours.
- A security item's approved fix stays with the fix runs: a signal that went quiet does not show that the gap is closed.
- The website relay says why it could not observe the sync, as a metric `reason_<cause>`
  ([ops-v1](../../../contracts/ops-v1/README.md)). `website_sync_provider_unavailable` is the token's faults only (none
  set, or GitHub answers 401, 403 or 404); `website_sync_unobserved` is new and takes the causes that pass by themselves
  or lie with the website. GitHub's rate limit, which it also says as a 403, is no longer taken for a missing permission.
- While a release is on its way, a website that already serves its build is no mismatch. The warning of 2026-12-22
  03:30:52Z fell into the last 32 seconds of a release: live at the site, not yet recorded at GitHub.
- When only the website was not seen, GitHub's evidence still counts: the relay is not `down`, and a failed or old check
  shows as well.
- One outage, one item: the rules are private and travel in the same pin.

## Remaining

- None.

## Merge order

The private change and this one in a single pin: the relay declares a code that the private inventory must know.

## Evidence

- `//dashboard:check` (unit, workerd, fault and browser checks), `//website-relay:check` with its fault tests,
  `//contracts/...`, `//tools/service-catalog/...`.

## After release

- The approved items whose problem went away close by themselves within a tick.
- Home's policy stays valid, and a website release raises no item.
