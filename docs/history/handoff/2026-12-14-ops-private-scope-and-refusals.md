# Private items' fix scope, named ops refusals, a failed probe's status code

Branch: claude/project-thread-v5wi3j
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Home's private catalogue carries each registration entry's app directory (`fix_roots`, `private/<dir>`), added by
  `.github/scripts/private_catalog.py` (`completeness.private_fix_roots`, the same ownership as the capability
  reports). The agent's item read gives an item of such an entry that directory as `fix_scope.root`: whole when no
  guarded path touches it, nothing when one covers it. Before, the round named the entry's id as the scope, which no
  fix run could land.
- The private tree's guard narrowed to its sensitive files (owner 2026-12-14, in the paired private change), so the
  parent splits each private app directory around the private policy's guarded paths when it writes the catalogue
  (`fix_splits`, `tools/service-catalog/fix_splits.py`, a port of Home's coversPath/touchesPath held to the shared
  cases, now also `guarded-path-touch-cases.json`), and Home serves that split, checked against its policy again
  (`repo-layout.ts` `privateFixScope`). `FixScope.paths` may hold 256 (a private split; a public one stays at 128), recorded in `proto/reviewed-rules.json`.
- Home approves a code change by the policy only when every scope path lies under a top-level directory of the last
  fresh layout read or a private entry's directory (`repo-layout.ts` `scopeKnown`); without a fresh read nothing is
  judged, as before.
- `ops_item_update` names the event field that does not fit its kind (`reason_missing`, `reason_not_allowed`,
  `plan_missing`, `plan_not_allowed`) instead of `invalid_input`, and a plan past its bounds is `plan_out_of_bounds`
  (a new guardrail code) for `ops_run`, an escalation and a fix run's new plan.
- A failed probe's observed item (tile or flow stage) carries the status code it answered as `metrics.http_status`;
  evidence stays codes, numbers, times and ids, so the endpoint is the item source's probe in the registry.
- The private gitlink moves to the paired private change (the ops round's prompt names `fix_scope.root`).

## Remaining

- None here. After the release, an open private item's `fix_scope` should list its directory's split instead of no
  paths (the agent's item read).

## Merge order

After the paired private PR (merged); the gitlink is its squash merge commit.

## Evidence

- Dashboard worker unit suite (49 files, 857 tests) and the runtime views, canary, attention, ops-home and guard suites
  pass locally; `tsc --noEmit` and ESLint clean. `test_private_catalog.py` 17, `test_fix_splits.py` 5 and
  `test_completeness.py` pass. The catalogue generated from the paired private change stays well under its
  32 KiB and Home's parser accepts it.
