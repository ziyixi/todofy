# Move the private pin only forward and release only from the current main

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-08

## Done

- Private Bazel (`private-check.yml`) takes `require_on_main` (boolean, default false) and `forward` (`''`,
  `when-base`, `required`; default `''`). `require_on_main` reuses the checkout's existing `branch: main` mode (the
  `PRIVATE_CHECKOUT_NOT_ON_MAIN` refusal that a branch push's `pin` job and every main run already use): the plan
  job's ancestry checkout takes `main` when the caller asks for it or the run is on `main`. The checkout action itself
  is unchanged.
- A new plan step right after the baseline import, `Require the pinned private revision forward of the base`: the
  base's own gitlink must be the pinned commit or one of its ancestors. Codes: `PRIVATE_PIN_FORWARD`,
  `PRIVATE_PIN_FORWARD_NO_BASE` (`when-base` with a base that pins none), `PRIVATE_PIN_NOT_FORWARD`,
  `PRIVATE_PIN_BASE_MISSING` (`required` without a base gitlink), `PRIVATE_PIN_INPUT_INVALID` (a value that is not 40
  lower-case hex, or another mode). `''` skips the step; it runs whether or not the plan is verified.
- CI's `Private Bazel` passes `forward: when-base` (its `needs` stays `private-prep`). The Private lane's plan passes
  `require_on_main: true` and `forward: required`, so the lane plans only a pin on the private `main` that descends
  from the released private commit (the released parent's gitlink), a rehearsal's too.
- Private release takes `require_current_main` (boolean, default false). Its first step, inside the
  `private-production` lock and before the checkouts and the entry point, reads `main`'s head up to three times and
  fails `PRIVATE_RELEASE_MAIN_MOVED` unless it is the caller's commit (`PRIVATE_RELEASE_MAIN_UNAVAILABLE` when GitHub
  does not answer). The lane's release passes `true`, Private operations passes `inputs.operation == 'release'`, and
  CI's callers and the lane's read-only check keep the default.
- Home: the comment above `ACTIONS_WORKFLOWS` says the private release runs in the Private lane and reconcile reports
  its failures. Comment only.
- `docs/ci-cd.md`: the forward check and its codes, the lane plan's main and forward requirements, a rehearsal's plan,
  `require_current_main` and its codes, and the rollback step that a re-run of Private operations is refused once
  `main` moved.
- Tests: checkout rows (a retried first main fetch, no main fetch for `any`, a non-main commit refused with full
  history, the plan checkout's branch truth table); the forward step run with bash on a synthetic repository (forward,
  equal, backward, divergent, missing object, empty base with each mode, non-hex values, bad modes); the current-main
  step run with bash and a stub `gh` (match, mismatch, retried and malformed reads, unavailable, skipped when false);
  the `with:` of every Private Bazel and Private release caller.
- `handoff/private-lane-reconcile-acceptance.md`: the checks after #286 merged moved to Done.

## Merged

Squash 88d7f3a0 (#303, 2026-12-08 06:31Z), gitlink 2027f309. It merged without archiving this file, so #321 kept it
as a `Branch: none` follow-up until the checks after the release were read; they are below.

## Merge order

1. The private docs pull request (merged as a merge commit, 950e55a5).
2. This branch, on `main` after #286, #294 and #302, with the gitlink on the private `main`'s head (2027f309, past
   #294's and #302's pins, so it also ships the private commits merged since); branch CI green (Private Bazel prints
   `PRIVATE_PIN_FORWARD`); squash merge.

## Evidence

- Direct tests with the container's SSH-to-HTTPS URL rewrite for GitHub unset (it sends the checkout harness's
  fetches past the fake ssh): ten `.github/scripts` suites 337 OK, `tools/bazel/ci` 196 OK, the same as on `main`.
  With the rewrite, only the checkout harness's subtests fail, on `main` (13) as on this branch (16: the same plus
  the three new harness rows).
- Bazel: `//.github/scripts:audit_test`, `//.github/scripts:docs_test`, `//handoff:check_test` and
  `//tools/bazel/ci:check` pass; `python3 tools/handoff/handoff_check.py --repo .` has no finding.
- 14 mutations of the new rules (the forward codes and condition, the branch expression, each caller's inputs, the
  main comparison, the retry, the step's condition and the input's default) each fail a test.
- Workflows parse as YAML; actionlint is clean on the five changed workflows.
- Lane rehearsal on this branch (before the gitlink move): the plan passed the main and forward checks
  (`PRIVATE_PIN_FORWARD`), `admit` printed (`busy` while another release held the lock) and the release and Home's
  deploy skipped.
- Release impact: `attr(tags, 'release:', //...)` over the changed labels' rdeps is `//dashboard:release` (the Home
  comment only); `recipe:` is empty. Of the changed labels only `private-release.yml` is an input of the private
  `:release`, so the plan selects a private release.

## After release (observed 2026-12-08)

- Merge CI 48002954429 green: `Private release in the private lane` and `Defer Home to the private lane` succeeded,
  `Dashboard deploy` and `Private deploy` skipped, `CI gate` green, Private Bazel printed `PRIVATE_PIN_FORWARD`.
- Lane 48003469713 at the merge commit: the plan printed `PRIVATE_PIN_FORWARD` (`forward: required`) from the private
  `main` checkout, `PRIVATE_LANE_ADMIT go=true reason=ready release_required=true`, `Private deploy` printed
  `PRIVATE_RELEASE_MAIN_CURRENT` and `PRIVATE_PUBLICATION_COMPLETE`, Home was built and deployed, and
  `PRIVATE_LANE_SETTLED release=true redeploy=true home=owed`.
- Its reconcile 48004756458 failed for two reasons outside this change: the infrastructure comparison because `main`
  moved during it (#321), and the registration job because the second private service that #302 registered was not
  deployed yet (`PROVIDER_HTTP_404`, `PRIVATE_REVISION_UNAVAILABLE`). That clears with its first deployment, after
  which `docs/history/handoff/2026-12-08-reconcile-identity-reporters.md` keeps its identity-free `/healthz` answer
  out of the revision check; a green reconcile after a lane release is tracked in
  `handoff/private-lane-reconcile-acceptance.md`. `metrics.py lane` was not run.

## Planned checks

- The merge's CI: the mode marker and `Defer Home to the private lane` succeed, `Dashboard deploy` is skipped,
  `CI gate` is green and Private Bazel prints `PRIVATE_PIN_FORWARD`.
- The lane at the merge commit: the plan passes the main and forward checks, `admit` goes, `Private deploy` prints
  `PRIVATE_RELEASE_MAIN_CURRENT` and releases, Home is owed and redeployed, `PRIVATE_LANE_SETTLED`; its reconcile is
  green, the private revision check reports the pin settled and `metrics.py lane` lists this pin.
- Rollback: `PRIVATE_LANE=old` if the lane misbehaves. To remove the change, revert only the workflow, test, docs and
  comment changes and leave `private/` at its current commit (a plain revert of the squash would also move the
  gitlink back, and the reverted workflows no longer check that); reverting Private release is itself another full
  private release.
