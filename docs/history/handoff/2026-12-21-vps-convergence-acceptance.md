# Watch the VPS runtime converge by itself

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: platform, vps
Check: owner: observe VPS runtime self-converging on next platform release

## Done

The convergence change (archived as `docs/history/handoff/2026-12-12-vps-convergence.md`) is merged.

## Remaining

1. Its own VPS release finishes, and Newsletter's overview shows no lingering `closing` activity outside runs
   (`inflight_count` 0).
2. The next scheduled Newsletter run is delivered.
3. The first time a release holds or a drain meets leftover activity, it finishes without a manual resume (the
   release's revision rises by the controller's continuation; Newsletter and the gateway show a new
   `personal-cloud.ziyixi.science/restarted-at` only when leftover activity held the drain). Archive this file then.

## Disposition

The outstanding checks moved to `handoff/vps-platform-live-checks.md`. Consolidation does not establish live acceptance.
