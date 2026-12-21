# Accept the shared Worker recipe canary on its first real use

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: ci, newsletter-console
Check: owner: observe shared worker_recipe canary + check-only preflight on next recipe change

## Done

The shared Worker recipe is its own facade. A `main` push that changes it releases only Newsletter console and runs a
read-only `Recipe check (<app>)` for every other recipe user that is not releasing; the other Worker deploys wait for
those checks. `Release-All: true` in the landing commit's trailer block releases all 14 Workers instead.

## Remaining

1. On the first `main` push that changes only the recipe, confirm: `Newsletter console deploy` is the only Worker
   deploy, the 13 `Recipe check (<app>)` legs pass, none of them reaches an upload or `Release <app>` step, and the
   run's minutes drop against a full fleet release (`python3 tools/bazel/ci/metrics.py`).
2. Decide whether a recipe check should fail when preflight reports any change other than `WORKER_VERSION_CHANGED`.
   Today it passes on a difference a release would update, so the Release-All rule in docs/ci-cd.md carries that gap.
3. `//fleet:release` and `//newsletter-console:release` still reach `//tools/cf-guard:toml.mjs`, a recipe file,
   through their public-navigation libraries, so a change to it releases those two directly as well.
4. The canary does not wait for the VPS rollout when that rollout is held (as before for any skipped rollout). Revisit
   only if a console change ever needs its newsletter backend first. In clock time the canary still starts only after
   every check leg finished, because it follows the VPS rollout, which follows Fleet and Model Router.
5. The check legs have no `max-parallel`; each holds its app's `<app>-production` lock, as reconcile's check does.

## After release

Archive this file once item 1 has been observed and items 2 to 5 are decided or recorded as accepted.

## Disposition

The release path is in use. On 2026-12-11 the Newsletter console was the only Worker deployed by CI, with 12
read-only preflights and Home deferred to its own lane. The set has grown to 15 recipe users. On 2026-12-21 the
shared change in #910 had 13 successful check-only jobs with no release or upload steps. Deploy published the
canary and the independently changed Home.

Using the job durations in `tools/bazel/ci/metrics.py`, the 13 checks took 3.07 runner minutes and the two Worker
deploys took 1.68. The 15 Worker deploys in #856 took 11.70 runner minutes. These are selected job totals for
different revisions. They do not measure end-to-end latency.

Navigation now reads each app's Wrangler file with the pinned workspace TOML parser. Only the shared recipe
reaches the guard's parser among Worker release inputs. The separate configuration tests still compare the actual
Wrangler settings.

The existing preflight policy, Release-All rule, ordering for a held VPS rollout and per-app production locks
remain in force. The console can still deploy while a backend rollout is on hold.
