# Let the private lane release and redeploy Home behind a switch

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- Repository variable `PRIVATE_LANE` (unset means `old`; any other value than `old` or `new` fails CI's Changes job
  and gate with `PRIVATE_LANE_MODE_INVALID`). Only Changes' `Read the private lane mode` step and the lane's `select`
  read the mode from it (the lane's concurrency group reads it only to pick a group). With it unset nothing CI runs or
  deploys changes; the lane only adds its daily `old_mode_schedule` no-op.
- CI in new mode, on a `main` push only (the lane follows push runs only): echo-only `Private release in the private
  lane` (the run's mode marker) and `Defer Home to the private lane` (Home's deploy owed to the lane when the pinned
  private source is not released yet, `PRIVATE_LANE_PENDING pending=true`); `Private deploy` and the private Home
  artifact run only in old mode; `Dashboard deploy` keeps its old-mode text and in new mode deploys Home's own changes
  unless a push's source is pending.
- Lane in new mode: plan from the released parent, `admit` (main still here, CI green here, no freeze and nothing else
  at the private release lock when a release is needed), `Private deploy` (CI's caller permissions and secrets),
  Home's comparison against the post-release private commit, Home's archive and `Dashboard deploy` with
  `require_ci_success`, `Private lane deferred` and `Private lane settled`. Release and Home deploy run only on `main`,
  in new mode, in the attempt `admit` decided in, never with a calibration input; every job below `admit` or `home`
  states `!cancelled()` and its needs' results (GitHub's implicit `success()` reads the whole needs chain). A
  dispatch on another ref is a rehearsal. A lane run that can neither release nor redeploy Home takes its own
  concurrency group, so it never replaces a pending one. Daily run 07:23 PST / 08:23 PDT.
- `docs/ci-cd.md`: the switch and how to read it, new mode, rehearsal, the replay rule, recovery, the residual
  overlap and the rollback runbook. Metrics categories for both new CI jobs.

## Remaining

1. Branch CI green.
2. Owner dispatches of Private lane on this branch (rehearsals; nothing releases or deploys):
   - `force_home=true`, other inputs empty. Expect: `select` reports `mode=new reason=rehearsal`, `plan` runs,
     `PRIVATE_LANE_ADMIT rehearsal=true go=<b> ...` printed, `PRIVATE_LANE_HOME redeploy=true reason=force_home`,
     `home-artifact` uploads `worker-dashboard-<tree>`, `Private lane settled` prints `PRIVATE_LANE_REHEARSED`, and
     `Private deploy` and `Dashboard deploy` are skipped (not `main`).
   - `compare_with=<OLDER_PRIVATE_SHA>` (an older commit on the private `main` whose catalogue or compiled policy
     digest differs from Home's current one), other inputs empty. Expect both private-catalog steps to run,
     `PRIVATE_LANE_HOME redeploy=true reason=digest`, `home-artifact` uploading and the same skips. A rehearsal with
     `compare_with` never counts Home as owed; `reason=owed` or `reason=current` fails this rehearsal.
3. After the squash merge, in old mode: the merge commit's CI run shows `Private deploy` and `Build Home artifact for
   private publication` exactly as before for its plan, and both private lane jobs skipped; Changes prints
   `PRIVATE_LANE_MODE mode=old`. The lane run it triggers takes old mode and reports `agree=true`.

## Merge order

After the shadow lane change (#254) is on `main` and at least one of its read-only private checks is green;
squash-merged on a weekday outside the weekly freeze, after the two rehearsals above. This change deploys nothing by
itself. `PRIVATE_LANE` stays unset until the later change that makes reconciliation follow the lane has merged:
before it, nothing alerts on a failed or deferred lane release.

## Evidence

Local only so far, on the branch commits:

- CI truth tables over mode x event x pending x Home change x release required (64 explicit rows), and the old-mode
  conditions match the conditions before this change on 4320 combinations; the lane's release and Home deploy never
  run off `main`, off the admitted attempt or with a calibration input. Job conditions are evaluated with
  `success()` over the whole needs chain, as GitHub does.
- The touched `.github/scripts` and metrics tests pass, except failures that already happen at the base under the
  system Python; Bazel audit, docs, handoff and CI-tool checks pass; no `release:` or `recipe:` target selected.

## After release

Keep `PRIVATE_LANE` unset until reconciliation follows the lane (a later change) and the owner's go. After the
owner sets `new`: the first `main` push shows the marker, the lane releases when the plan selects it and prints
`PRIVATE_LANE_SETTLED`. Rollback: set `PRIVATE_LANE=old` and follow the runbook in `docs/ci-cd.md`; to remove the
change, revert the squash commit after setting `old`.
