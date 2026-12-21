# Restore the observer's CronJob list after the release scope holds it

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: platform, fleet
Check: owner: confirm observer CronJob listing remains intact after release scope

The hold is described in `docs/history/handoff/2026-12-11-observer-cronjob-grant-hold.md`.

## Remaining

- After Private administration `k3s-plan` and `k3s-apply` of the release scope: restore the rule (revert PR 481).

## Disposition

Restored by #505. The observer discovery role again lists batch CronJobs.
