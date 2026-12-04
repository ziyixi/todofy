# Accept main's tree reuse on natural pushes

Branch: none
Status: merged
Archived: 2026-12-04

## Done

Tree reuse is the default on `main` (`docs/history/handoff/2026-12-04-tree-reuse-switch.md`): a `main` push reuses a
green branch push run of the same code tree whose `CI gate` passed. With the same plan base it reruns only the
`main_always` leaves (`full`); with another base it runs the plan minus the leaves that run proved (`partial`);
otherwise the whole plan (`none`). Worker archives come from that run all or nothing; images and the extension only
when its head SHA is main's SHA. The repository variable `CI_REUSE_MODE=sha` restores the exact-SHA rule.

## Evidence

`python3 tools/bazel/ci/metrics.py reuse --runs 12` on 2026-12-04, covering every `main` push since the switch
(`f26e4160` to `756f0f05`):

- 9 pushes in `tree` mode, all green and each followed by a green `Personal cloud reconcile`: 7 `full`
  (`SAME_TREE_SAME_BASE`) and 2 `none` (`NO_GREEN_TREE_RUN`), no `partial`. The `full` runs re-ran 0 runner minutes
  of checks the branch run had proved (public checks, Worker archives and private tests all 0).
- On `full` pushes no `Build artifact (worker, <app>)` job ran: the selected Worker deploys took the branch run's
  archives (for example `8092c7f9`, which released Home and the recipe canary in about 4 minutes).
- The first push with an empty `full` plan after the fast lane (`a9c1e2ff`) logged `REUSE_FAST_LANE=true`, its Changes
  job took about 20 s and the run 1 min 46 s; a push whose plan carries recipes logs
  `REUSE_FAST_LANE=false reason=PLAN_HAS_RECIPES`.
- No decision looked wrong and no deploy fetched an artifact from the wrong run, so `CI_REUSE_MODE` stayed unset.

## After release

Tree reuse stays the default. Rollback stays the repository variable `CI_REUSE_MODE=sha` (docs/ci-cd.md).
