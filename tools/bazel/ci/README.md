# Affected checks and releases

`plan.py` discovers public `:check` leaves and release facades at the current and baseline revisions. Fixed Target
Determinator compares the targets present in both. New compatible checks and releases are selected individually, so
adding a test does not select unrelated publications. The planner emits test groups and releases from the Bazel graph.

The plan also records the checked-out commit's code tree (`git rev-parse HEAD^{tree}`), which names its Actions
artifact `bazel-plan-<tree>`, and `main_always`: the selected leaves tagged `main_always`, `cpu` or `container`, whose
results depend on the runner as well as the source. Every such leaf in scope must also carry `external` or `no-cache`,
so Bazel never answers it from a cache; planning fails otherwise. Main still reuses only exact-SHA branch runs; the
tree and the list prepare reuse across a squash merge, whose new SHA keeps the branch's tree.

Each public release filegroup includes its real archive and its own publication wrapper and action. A Worker release
names the shared Worker release recipe by tag instead of depending on it:

```starlark
filegroup(
    name = "release",
    srcs = [":tasks", "//.github/actions:release-tasks/action.yml", "//tasks/deploy:deploy_vars"],
    tags = ["artifact://tasks:tasks", "recipe-user:worker", "release:worker:tasks"],
    visibility = ["//visibility:public"],
)
```

Release kinds are the ones CI currently uses: `worker`, `image`, `extension`, `website`. Independent Recall Worker/ZIP
and Website site/relay inputs have independent filegroups. Test and source dependencies remain in their actual
libraries; release groups add the execution inputs publication consumes.

Markdown is not an input of the whole-repository audit (`//:repository_audit_files`), so a documentation-only change
no longer selects `audit_test`, `generated_config_test` or the `cf-guard` tests. Each package's `.md` files are in its
`doc_audit_files`, gathered by `//:repository_doc_files` for `//.github/scripts:docs_test` alone. A document then
selects `docs_test`, `//handoff:check` for handoff files and archives, and only the app tests or releases that really
read it (`bazel query 'kind(".*_test", rdeps(//..., <file label>))'` lists them).

A shared release recipe is a filegroup of its own tagged `recipe:<kind>`; today only
`//tools/cloud-release:worker_recipe` (`recipe:worker`). On a push, `plan.py` reads it with `RECIPES_QUERY`, whose
pattern is anchored so the users' tags never match, and validates it strictly against the release facades: one
`recipe:<kind>` tag of a recipe kind and no `release:`, `artifact:` or `recipe-` tag on the recipe; exactly one
`recipe-user:worker` on every Worker release and no recipe tag on another kind; exactly one `recipe-canary:worker`
(Newsletter console). The recipe is a Target Determinator candidate like a release facade, and the plan records the
affected ones as `recipes` (`{kind, target, users, canary}`). `release_all` is true when a commit in `base..HEAD`
carries the git trailer `Release-All: true` exactly (key case and lowercase `true`, in the trailer block as
`git log --format=%(trailers:only,unfold)` reads it; a body line does not count). A dispatch records neither.

`releases.py` supplies the Actions decisions: cumulative successful-main base, explicit application dispatch, existing
Newsletter/Platform pairing, held VPS resume, exact-SHA green branch artifact reuse, and exact-SHA green branch
private verification reuse (`private_verified`). On a push it also adds each affected recipe's canary to the releases,
or every Worker when `release_all` is true, and publishes `recipe_check` and `recipe_check_matrix`
(`{"include":[{"app":...}]}`): the recipe's other users that are not releasing, which ci.yml's `worker-recipe-check`
runs check-only before the other Worker deploys. It also publishes `release_all`. A dispatch and a resume ignore
recipes and Release-All. Artifact reuse requires all producers and their unexpired artifacts;
private check reuse still recomputes cumulative `release_required`, runs `private-home-artifact` and production
verification when selected, and never skips the cumulative public check plan. Its GitHub reads make up to three
attempts (2 s, then 5 s apart) on server errors, timeouts and lost connections, never on 4xx; job listings are paged
at 50 until `total_count`. An exhausted read still fails the step, so the cumulative base fails closed. Worker
archives are named `worker-<app>-<tree>` (an exact-SHA run has the same tree); images (`<app>-image-<sha>`) and the
Recall extension (`recall-extensions-<sha>`) embed the commit and keep their SHA names.

`run.py` executes one affected group with Bazel. Node, Python and generic checks (including Go) run up to four at once;
workerd, CPU, browser and container groups run one at a time. The serial workerd leaves are balanced by recorded
duration over three shards that run on separate runners and share one cache key: heaviest first, each leaf goes to the
least loaded shard, weighed by its median seconds in `test_durations.json` (a leaf without an entry weighs the median of
all entries; ties go to the label, then the lower shard). Only the first shard to finish saves the cache, and the other
two shards' new outputs are dropped. CPU test results are not reused. Browser environment preparation is an explicit CI
step; owner browser profiles are never used.

Caches are written only by `main` pushes. Planning analyzes the whole graph, so it alone saves the downloaded
repositories that every job restores. That entry (about 2.4 GB) is keyed by the lockfiles alone, so `main` uploads it
again only when a lockfile changes; a new download that leaves every lockfile unchanged comes from the network until
then. Each check family saves its action cache after `run.py` stops Bazel and trims it to 1.5 GiB, least recently used
first. Those keys carry the revision so the entries stay current: every family that runs on a `main` push uploads a new
entry, the 10 GB quota fills within a few pushes, and GitHub evicts the least recently used entries. Superseded entries
of busy families go first, but a family that has not run for several pushes can also lose its entry and then starts cold
once. Branch, artifact and private jobs only restore. Artifact jobs restore just the repositories: their stamped builds
took 30 to 90 seconds without action cache hits, far less than the check groups. Restore keys prefer the same lockfiles
and fall back to the newest entry for the platform, so a dependency change starts warm instead of downloading every
repository again. Downloaded repositories are not trimmed: if their entry grows large, change the key prefix once.

```sh
python3 -m unittest discover -s tools/bazel/ci
python3 tools/bazel/ci/plan.py --output /tmp/bazel-plan.json
python3 tools/bazel/ci/run.py --plan /tmp/bazel-plan.json --group python
```

Without `--base`, a local branch compares against its merge base with `origin/main`. Main and manual dispatch
check the complete graph; cumulative main evidence is resolved only by `releases.py baseline` in CI.

Manual dispatch uses `--app all`, `--app both` (Todofy and Mail Hero), or one catalog app. Its checks include that
application's public root plus shared proto/contract/package/tool/audit/infra roots. Newsletter and Platform retain paired
checks; a Codex gateway resume also checks Platform source. `--resume-vps-release` excludes container tests and image
release facades before the TD comparison, so continuing a held release builds no replacement image. The full release
catalog remains available to the publication helper.

For release selection, resolve a cumulative base and pass `--base COMMIT` plus
`--release-input-query 'attr(tags, "release:", //...)'`. The root CI workflow contains the full invocation. A clean
checkout and the pinned Bazel/Target Determinator binaries are required. Graph failures stop planning. An empty
baseline or a commit predating `MODULE.bazel` explicitly selects all current candidates.

`private_test_summary.py` turns the private test steps' Bazel build event file into counts and
`PRIVATE_TEST_<STATUS> <hash>` lines for the public log and job summary; its `--map` mode maps hashes back to labels
locally only ([CI/CD](../../../docs/ci-cd.md#private-checks)).

`private_target_index.py` hands the private test shards positions in the private test list instead of names: `encode`
indexes the planner's selection against `bazel query 'tests(@private//:check)'` (the list's order and digest keyed
with the private checkout's tree id), `decode` checks the list's digest and writes one shard's labels, and either
prints only a fixed code when it fails.

CI runs only the unit tests (`//tools/bazel/ci:check`): grouping, sharding, cache trimming, cumulative publication
retry, paired images, resume and artifact reuse. `graph_test.py` is a separate manual fixture, not part of any check
or CI run. It builds a synthetic repository and runs real Git, Bazel and Target Determinator over source-only,
unused-document, release-input-only and image changes, new tests and releases, worker dispatch isolation, resume source checks
and the recorded tree and `main_always` list (its container checks carry `no-cache`, like the real ones). Its image
actions deliberately fail if built, so the resume case also proves that no image action ran. It also covers a
recipe-only change (no release, the affected recipe with its users and canary), a change to one recipe user's own
manifest and a `Release-All: true` trailer. Run it after changing the planner's queries or upgrading Bazel or Target
Determinator:

```sh
bazel run //tools/bazel/ci:graph_test -- --bazel "$(command -v bazel)" --determinator "$(command -v target-determinator)"
```

## Tree reuse in shadow

`releases.py baseline` (in Changes and in Prepare private verification) reads the repository variable
`CI_REUSE_MODE`: unset or empty means `sha`, today's exact-SHA rule, and `tree` is the only other value. Anything else
fails the step, and so the gate. On every `main` push the Changes step (`baseline --shadow`) also decides, read-only,
which green branch run of the same code tree main could reuse. Prepare private verification runs without `--shadow`:
it makes the same lookup only in `tree` mode, where its `private_verified` can use it, and in `sha` mode logs
`NOT_COMPUTED` instead of repeating a lookup nobody reads in front of the private build.

- The `bazel-plan-<tree>` artifact listing only nominates runs, the newest five unexpired ones from a branch. Their
  names prove nothing, since a branch runs its own `ci.yml`. GitHub's run record must show this workflow, a push, a
  success and a branch other than `main`; the head commit must have this tree by GitHub's commit record (so the run
  used this same `ci.yml`); and the run's latest `CI gate` must have passed.
- The run's plan must carry the same tree and a `main_always` list. `full` means its base equals this main run's
  cumulative base, so it checked the same diff; `partial` means the base differs (typically the push after a failed
  main run); `none` means no run qualifies (`NO_GREEN_TREE_RUN`, `NO_USABLE_PLAN`). Plans are read newest first until
  one is `full`, so an older `full` run wins over a newer `partial` one (stacked branches after a failed main run).
- Every read shares one 25-second budget, with the usual retry. Any lookup or download error, or a spent budget, is
  `none` with `REUSE_LOOKUP_FAILED`: the lookup never fails or holds up the step.

The step logs the decision as one line with public commit, tree and run IDs and codes only (here shortened), and on
`main` adds it to the step summary:

```text
REUSE_SHADOW {"base":"8beb…","branch_head_sha":"675e…","mode":"sha","reason":"SAME_TREE_SAME_BASE","run_id":"4712…","scope":"full","tree":"3ad0…"}
```

Its outputs always include `reuse_scope` (`none` on branches, dispatches and failed lookups), `reuse_run_id` and
`reuse_run_url`. In `sha` mode they stay `none` and empty, and every other output keeps its released value. In `tree`
mode they carry the decision, and a `full` run whose private check passed also sets `private_verified`. No job reads
the reuse outputs yet, so leave `CI_REUSE_MODE` unset: it stays `sha` until `metrics.py reuse` shows at least 20 main
pushes with mostly `full` decisions and equal main-built and branch-built Worker archive digests. The change that
lets main act on the decision follows that evidence.

## Metrics

`metrics.py` is a read-only operator tool; no workflow runs it. It needs a signed-in `gh` and a fetched
`origin/main` (it never fetches). Through `gh api` it reads the window's runs, every attempt's jobs (50 per page,
with the same bounded retry), the allowlisted `key=value` outputs in the Changes job log (`base`, `tree`, reuse flags
and `reuse_*`, `<app>_deploy`, `recipe_check`, `recipe_check_matrix` as a list of app names only, `release_all`) and
compare or tree reads for branch commits; file lists and gitlinks come from read-only Git. It
reports main wall time (p50/p90 of the latest attempt); reuse eligibility of main runs against earlier green branch
runs (same SHA, same tree, same tree and base) next to the reuse the Changes job actually did; runner minutes by job
category and by pin class (`pin-only`, `pin+md`, `pin+code`, `no-pin`: main compares with its first parent, a branch
with its merge base), counting each executed job once although a re-run repeats the passed ones; app releases whose
directory did not change since the release base; Home release jobs, uploads and whether Home's own change or a
private release triggered them; main failures by the categories of the final attempt's failed jobs (aggregators only
when nothing else failed); reruns; private re-tests of a revision a branch already passed; and time after the gate.

Job logs are kept 90 days and plan artifacts (`bazel-plan-<sha>`, read as a fallback, as is a future tree-named
plan) 7 days; missing data is listed under coverage, never guessed. A main run whose commit or first parent is not in
the local clone counts under coverage (`main gitlinks`) rather than as a gitlink move. Such a run, and a branch run
whose files are unknown, is not cached, so a run after `git fetch origin main` reads it in full. Output carries
category labels, counts and public commit prefixes only: no job names, commit titles, branch names or private
revisions (a gitlink is kept only as a truncated hash, unsalted, so it hides nothing the public tree does not show).
It refuses private repositories and cache or snapshot paths inside the repository. `:metrics_test` is hermetic and
also requires every `ci.yml` job to map to a category, so a change that renames a job or a step the metrics read
updates `metrics.py` in the same change. A `Recipe check (<app>)` job is its own `recipe-check` category and never
counts as a Worker release.

`metrics.py reuse` (`--runs 20` by default) reads the last completed `main` push runs. From each Changes job log it
takes the `REUSE_SHADOW` line (a run from before the shadow or with an expired log counts as without a decision) and
counts decisions by mode, scope and reason. For `full` scope it adds up the runner minutes main would have skipped:
that run's public check groups other than `cpu` and `container` (whose leaves are `main_always`), its Worker archive
builds and its private test shards. A `main_always` leaf in another group would keep that group, so this is an upper
bound. For each `full` or `partial` decision it downloads the `worker-<app>-<tree>` artifacts that both the main run
and the named branch run built and compares their manifests' `archive_sha256`, after checking that each manifest
names that app and tree and matches its own archive: `match`, `mismatch`, `invalid`, `unreadable`, `expired` when
either run's artifact is listed as expired, or `unpaired` for an app only one run built. Differences name the app and
both run IDs. Only `match` and `mismatch` are evidence: the report also counts the `full` or `partial` decisions where
no digest was compared (archives expired, never built or unreadable). Plan and Worker artifacts are kept for 7 days,
so run it within a week of the pushes it should check. A step that could not read its own tree logs it empty with
`REUSE_LOOKUP_FAILED`, which counts as that reason. `--no-archives` skips the downloads and `--json` prints JSON; it
writes nothing.

`metrics.py durations` rebuilds the shard weights from Bazel's `PASSED in Ns` summary lines in the `Bazel (workerd-N)`
job logs of the last 40 successful `main` pushes (`--runs`), taking each label's median in whole seconds. Its one write
is the `--output` file (stdout without it); it accepts only public `//` labels and leaves the file untouched when it
finds no times. Refresh the committed file when shard times drift apart or after adding several workerd tests; a stale
file only costs balance, never coverage, and planning stays offline and deterministic.

```sh
git fetch origin main
python3 tools/bazel/ci/metrics.py durations --output tools/bazel/ci/test_durations.json
python3 tools/bazel/ci/metrics.py --cache-dir   # no --since/--until: the last 8 days
python3 tools/bazel/ci/metrics.py --since 2026-11-25 --until 2026-12-03 --json --save-snapshot "$TMPDIR/ci.json" > "$TMPDIR/before.json"
python3 tools/bazel/ci/metrics.py --snapshot "$TMPDIR/ci.json" --details --compare "$TMPDIR/before.json"
python3 tools/bazel/ci/metrics.py reuse --runs 20
```

## Note for plan reuse

A later change that copies `base`, `release_catalog` and `releases` from a reused branch plan instead of planning
again must also copy `recipes`, or the canary rule would be lost. It must not copy `release_all`: main computes it with
`plan.release_all` over its own baseline (`baseline()`, never the copied branch base) to `HEAD` and uses that value
alone, exactly as a fresh plan of the same push would. A trailer that only the squash message carries is in no branch
commit, and after a squash merge one that only a branch commit carried is not in main's range. `releases.py select`
reads both keys and fails when either is missing.

See [CI/CD](../../../docs/ci-cd.md) for publication gates and runtime verification.
