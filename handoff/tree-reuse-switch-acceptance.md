# Accept main's tree reuse on natural pushes

Branch: none
Status: follow-up
Updated: 2026-12-04

## Done

Tree reuse is the default on `main` (`docs/history/handoff/2026-12-04-tree-reuse-switch.md`): a `main` push reuses a
green branch push run of the same code tree whose `CI gate` passed. With the same plan base it reruns only the
`main_always` leaves (`full`); with another base it runs the plan minus the leaves that run proved (`partial`);
otherwise the whole plan (`none`). Worker archives come from that run all or nothing; images and the extension only
when its head SHA is main's SHA. The repository variable `CI_REUSE_MODE=sha` restores the exact-SHA rule.

## Remaining

1. On the first `main` pushes check in the Changes log and step summary:
   - the decision is `full` with `SAME_TREE_SAME_BASE` (or `partial`/`none` with a reason that fits the push), and
     `reuse_run_id` names the branch run;
   - on `full`, no `Build artifact (worker, <app>)` job ran (archives came from the branch run); an image or the
     extension is rebuilt only when the branch head SHA differs from main's SHA (always after a squash merge);
   - only `main_always` leaves ran, Private Bazel ran verified, and `CI gate` passed;
   - the selected Worker, image and private deploys passed, and the `Personal cloud reconcile` of that SHA passed.
2. On the first `main` push with an empty `full` plan after the fast lane landed
   (`docs/history/handoff/2026-12-04-main-fast-lane.md`): the Changes log shows `REUSE_FAST_LANE=true`; the Bazel
   set-up, the Target Determinator install and the repository cache restore and save were skipped, and of the
   repository cache steps only `Probe the repository cache key (lookup only)` ran; the Changes time drops; `CI gate`
   and the same SHA's `Personal cloud reconcile` pass. Other pushes log `REUSE_FAST_LANE=false reason=<code>`.
3. `python3 tools/bazel/ci/metrics.py reuse --runs N`, with N no larger than the pushes since the switch: the
   `tree mode (acted on), still ran` line should be near zero.
4. Rollback, if a decision looks wrong or a deploy fetches the wrong artifact: set the repository variable
   `CI_REUSE_MODE=sha` (Settings, Secrets and variables, Actions, Variables) and re-run or push; delete it to turn
   tree reuse back on. A `full` plan that does not match fails Changes on its own (fail closed), and the same
   variable gets `main` going again. The same variable turns off the fast lane, which needs `full` scope.

## After release

Archive this file in the next pull request once five `main` pushes have passed with a `full` or `partial` decision,
with their counts. A wrong decision is fixed forward in a small pull request, or switched off with the variable.
