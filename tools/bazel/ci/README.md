# Affected checks and releases

`plan.py` discovers public `:check` leaves and release facades at the current and baseline revisions. Fixed Target
Determinator compares the targets present in both. New compatible checks and releases are selected individually, so
adding a test does not select unrelated publications. The planner emits test groups and releases from the Bazel graph.

Before filtering by app or changed inputs, the planner checks the full current graph. Every non-manual test
must be reachable from a `:check` visible to the root package, and every target tagged `release:` must be visible
to that package. Add a missing test to its owning suite or grant the root facade `//:__pkg__` visibility.

The plan also records the checked-out commit's code tree (`git rev-parse HEAD^{tree}`), which names its Actions
artifact `bazel-plan-<tree>`, and `main_always`: the selected leaves tagged `main_always`, `cpu` or `container`, whose
results depend on the runner as well as the source, with `main_always_groups`, the group of each. Every such leaf in scope must also carry `external` or `no-cache`,
so Bazel never answers it from a cache; planning fails otherwise. The tree and the list let main reuse a green branch
run across a squash merge, whose new SHA keeps the branch's tree ([Tree reuse](#tree-reuse)).

Each public release filegroup includes its real archive and its own publication wrapper. A Worker release
names the shared Worker release recipe by tag instead of depending on it:

```starlark
filegroup(
    name = "release",
    srcs = [":tasks", "//tasks/deploy:deploy_vars"],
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
the tree reuse decision ([Tree reuse](#tree-reuse)), green branch artifact
reuse and green branch private verification reuse (`private_verified`). On a push it also adds each affected recipe's canary to the releases,
or every Worker when `release_all` is true, and publishes `recipe_check` and `recipe_check_matrix`
(`{"include":[{"app":...}]}`): the recipe's other users that are not releasing, which ci.yml's `worker-recipe-check`
runs check-only before the other Worker deploys. It also publishes `release_all`. A dispatch ignores
recipes and Release-All. Artifact reuse requires all producers and their unexpired artifacts;
private check reuse skips Private Bazel's checks and its plan (the Private lane compares the release inputs, releases the
private application itself and builds Home's archive after its release), keeps its pin checks, and by itself never
narrows the public check plan. Its GitHub reads make up to three
attempts (2 s, then 5 s apart) on server errors, timeouts and lost connections, never on 4xx; job listings are paged
at 50 until `total_count`. An exhausted read still fails the step, so the cumulative base fails closed. Worker
archives are named `worker-<app>-<tree>`, so a run of another commit with the same tree can supply them; images
(`<app>-image-<sha>`) and the Recall extension (`recall-extensions-<sha>`) embed the commit and keep their SHA names,
so only a run of the same commit can.

`run.py` executes one affected group with Bazel. Node, Python and generic checks (including Go) run up to four at
once; workerd, CPU, browser and container groups run one at a time. The serial workerd leaves are balanced by recorded
duration over up to four shards, the browser leaves over up to two (`browser-1`, `browser-2`) and the Node leaves,
every ESLint run among them, over up to three (`node-1` to `-3`); each family's shards run on separate runners:
heaviest first, each leaf goes to the least loaded shard, weighed by its median seconds in `test_durations.json` (a
leaf without an entry weighs the median of all entries; ties go to the label, then the lower shard). A family opens
one shard per `SHARD_SECONDS` (180) of recorded time it selected, up to its number, so a small change does not take
three or four runners for a minute's work each. `metrics.py durations` records the workerd and browser families; Node
leaves deal round-robin. The matrix starts the groups in `GROUPS` order, longest first, so the ones a branch run's
`max-parallel` holds back are short. CPU test results are not reused. Browser environment preparation is an explicit
CI step, the composite action `browser-packages`: Chromium's OS libraries for every browser group (about 15 seconds),
WebKit's 222 MB of packages only for a group with a test tagged `webkit` (`browser_host.py` says which); owner browser
profiles are never used. A job of the drill's workflow keeps both sets in the Actions cache on `main`, one for each
runner image. Every other run installs its image's set, or another image's when that gives every library asked for,
without asking Ubuntu's mirror, which some runners read at 55 KB/s; otherwise the packages are downloaded. `run.py
--keep-going` adds Bazel's `--keep_going`, so a target that fails to build does not stop the group's other targets
from being built and tested; the new-account drill's groups use it, CI's don't. A failing test never stops a group
either way: Bazel runs every test of the group (`--test_keep_going` is on by default).

The [new-account drill](../../../.github/workflows/account-drill.yml) runs the tests a synthetic account's rebuild changes
in these same groups. Its plan job rebuilds the checkout once (`tools/cloud-bootstrap/account_drill.py`), queries the
affected tests and runs `drill_shards.py plan`: `target_groups` over every queried test, refused (exit 1 with a fixed
code, the missing labels on stderr) unless the groups hold each queried test exactly once and only groups `run.py`
knows; then it writes the rebuild as a binary patch (new files included) and `plan.json` with the commit's code tree and
the digests of the patch and of `changed.txt`, and outputs the matrix, `has_work` and the plan's digest. Each matrix
job restores its family's action cache from main (never saves one), downloads the plan, and `drill_shards.py apply`
refuses a plan whose digest is not the plan job's output, another code tree or an unclean checkout, applies the patch
and requires the checkout's changed list and whole diff to have the plan's digests before `run.py --group <group>
--keep-going`. An empty plan is `has_work=false`: the matrix jobs are skipped and the drill's gate passes, so Home does
not report a failure for a rebuild no test reads.

After the group's tests, `run.py` reads their build events and prints, for tests that executed in this run (not
cached), each bound a test recorded with `tools/workerd-cpu`'s `assertBelow` (`TEST_BOUND`, or `TEST_BOUND_NEAR` from
90% of the bound) and each test attempt that took 90% of its Bazel timeout (`TEST_NEAR_TIMEOUT`). The lines are the
weekly [CI health](../../../docs/ci-health.md) run's evidence of a test near its limit (the `TEST_BOUND` lines fold
into a `Measured bounds` log group); they never fail the job, which exits with Bazel's status.

Caches are written only by `main` pushes. Planning analyzes the whole graph, so it alone saves the downloaded
repositories that every job restores. That entry is keyed by the lockfiles alone, so `main` uploads it again only when
a lockfile changes; a new download that leaves every lockfile unchanged comes from the network until then. The saving
push runs `repository_cache.py start` right after the restore, which drops Bazel's extracted copies (the repository
contents cache under `contents/`), so planning reads every archive it needs and Bazel refreshes its modification time;
`repository_cache.py prune` then removes every archive older than the start and the copies extracted meanwhile, and
logs `REPOSITORY_CACHE_PRUNE kept=… removed=…` with sizes. The entry holds only the current archives (about 2.2 GB in a local
whole-graph fetch, against 5.2 GB with copies and older versions on 2026-12-15); each job extracts what it uses, which took about as
long as restoring the copies (60 s for the whole graph against 30 s plus a 3 GB larger download).

One copy is worth its size: the Go repository tools, which Gazelle compiles in a repository rule, so no action cache
holds them and every job that reaches a Go module waited 20 to 40 s for them. On a `main` push without an exact entry,
`repository_cache.py go-tools` removes the other copies and the run saves this one (22 MB) under its own key, the module
lockfiles; planning and test jobs (the new-account drill's too) restore it over the repository entry, and Bazel uses it only while the inputs it
recorded still match. It has its own key because release jobs restore the repository entry and accept only archives
checked against a recorded hash. The pinned Lean toolchain is marked reproducible, so a job that compares two
checkouts extracts it once.

Each check group saves its action cache on a `main` push that missed its exact entry, keyed by the lockfiles, the
UTC ISO week and the group, so a group writes at most one entry a week per lockfile set. Shards of a family
(`workerd-1` to `-4`, `node-1` to `-3`, `browser-1` and `-2`) run at once and keep an entry each: a key they shared took only the first
shard's save (the others logged "Unable to reserve cache") and then hit for the rest of the week. A group without
its entry restores the newest of its family from the same week, then from the same lockfiles, then any. Entries
were 170 to 490 MB on 2026-12-15; past the 10 GB quota GitHub evicts the least recently used. Branch, artifact and private jobs only restore. Artifact jobs restore just the repositories: their stamped builds
took 30 to 90 seconds without action cache hits, far less than the check groups. Restore keys prefer the same lockfiles
and fall back to the newest entry for the platform, so a dependency change starts warm instead of downloading every
repository again. Private jobs restore a public action cache under its saved path (an entry's version includes the
path, so a restore under another path never matched) and move it to an ephemeral directory.

```sh
python3 -m unittest discover -s tools/bazel/ci
python3 tools/bazel/ci/plan.py --output /tmp/bazel-plan.json
python3 tools/bazel/ci/run.py --plan /tmp/bazel-plan.json --group python
```

Without `--base`, a local branch compares against its merge base with `origin/main`. Main and manual dispatch
check the complete graph; cumulative main evidence is resolved only by `releases.py baseline` in CI.

Manual dispatch uses `--app all`, `--app both` (Todofy and Mail Hero), or one catalog app. Its checks include that
application's public root plus shared proto/contract/package/tool/audit/infra roots.

For release selection, resolve a cumulative base and pass `--base COMMIT` plus
`--release-input-query 'attr(tags, "release:", //...)'`. The root CI workflow contains the full invocation. A clean
checkout and the pinned Bazel/Target Determinator binaries are required. Graph failures stop planning. An empty
baseline or a commit predating `MODULE.bazel` explicitly selects all current candidates.

`private_test_summary.py` turns the private test steps' Bazel build event file into counts and
`PRIVATE_TEST_<STATUS> <hash>` lines for the public log and job summary, and lists each test that used 90% of its
Bazel timeout (`PRIVATE_TEST_NEAR_TIMEOUT`); its `--map --salt-file` mode maps hashes back to labels locally only ([CI/CD](../../../docs/ci-cd.md#private-checks)).

`private_target_index.py` hands the private test shards positions in the private test list instead of names: `encode`
indexes the planner's selection against `bazel query 'tests(@private//:check)'` (the list's order and digest keyed
with the private checkout's tree id), `decode` checks the list's digest and writes one shard's labels, and either
prints only a fixed code when it fails.

`branch_slots.py checks artifacts drill` (in Changes) and `private private_order` (in Prepare private verification)
decide whether a branch run's heavy jobs share runners, so main's jobs do not wait behind them: see [Runners for main](../../../docs/ci-cd.md#runners-for-main). It counts, among the newest 100 runs
and with one read, those queued or in progress and the branch runs whose jobs all wait for a slot, and writes
`<use>_slots`, a JSON list of concurrency groups by job index, or an empty value.

`settings_lane.py` decides in Changes and in the private preparation whether a branch push changes only settings, which
run only their own `:settings_check` targets ([Settings](../../../docs/ci-cd.md#settings)); `LANES` lists each directory
and its target.

`private_order.py` serves the Private order run, which checks a pin with the merge base's public files
([CI/CD](../../../docs/ci-cd.md#public-half-first)): `required` decides in CI's private preparation whether a branch
needs it, and `tree` checks out, in each of the run's jobs, a local commit holding the base's tree with the branch's
gitlink; either prints one line, or a fixed code when it fails.

`public_names.py` holds rule PUBLIC-NAMES: `branch` judges a branch's name and its pull requests' titles against the
private words of the private checkout (the plan job of Private Bazel runs it on branch pushes; run it with `--show`
before your first push), and `main --since <revision>` the titles that landed on `main`
([CI/CD](../../../docs/ci-cd.md#private-checks)).

`private_failure_logs.py seal` turns the output a failing private check step kept in a runner directory (or a passing
test step: the failed attempts of a test that passed only on a retry) into one
file sealed with keys derived from the same tree id (an HMAC-SHA256 keystream and MAC, standard library only), removes
the directory and prints only a fixed line or code; the job uploads that file. The private repository's
`ci/failure_logs.py` opens it. Its `keep` command is how a failed private release operation (`private-release.yml`)
fills such a directory: it writes the tail of the operation's runner log without the step's secrets (mask command
values and secret variables become `***`) and prints nothing, or one fixed code.

CI runs only the unit tests (`//tools/bazel/ci:check`): grouping, sharding, cache trimming, cumulative publication
retry, artifact reuse, and the drill's shard coverage and digests (`drill_shards_test`).
`graph_test.py` is a separate manual fixture, not part of any check or CI run. It builds a synthetic repository and
runs real Git, Bazel and Target Determinator over source-only,
unused-document, release-input-only and image changes, new tests and releases, worker dispatch isolation
and the recorded tree and `main_always` list (its container checks carry `no-cache`, like the real ones). It also covers a
recipe-only change (no release, the affected recipe with its users and canary), a change to one recipe user's own
manifest and a `Release-All: true` trailer. Run it after changing the planner's queries or upgrading Bazel or Target
Determinator:

```sh
bazel run //tools/bazel/ci:graph_test -- --bazel "$(command -v bazel)" --determinator "$(command -v target-determinator)"
```

## Tree reuse

`releases.py baseline` (in Changes and in Prepare private verification) reads the repository variable
`CI_REUSE_MODE`: unset, empty or `tree` means tree reuse (the default), and `sha` is the rollback to the exact-SHA rule.
Anything else stops the step with `::error::REUSE_MODE_INVALID: ...` (exit 2, the value not echoed), and so the gate.
On every `main` push the Changes step (`baseline --shadow --verified-plan <file>`) decides which green branch run of
the same code tree main reuses. Prepare private verification runs without `--shadow`: it makes the same lookup only in
`tree` mode, where its `private_verified` uses it, and in `sha` mode logs `NOT_COMPUTED` instead of repeating a lookup
nobody reads in front of the private build.

- The `bazel-plan-<tree>` artifact listing only nominates runs, the newest five unexpired ones from a branch. Their
  names prove nothing, since a branch runs its own `ci.yml`. GitHub's run record must show this workflow, a push, a
  success and a branch other than `main`; the head commit must have this tree by GitHub's commit record (so the run
  used this same `ci.yml`); and the run's latest `CI gate` must have passed.
- The run's plan must carry the same tree and a `main_always` list. `full` means its base equals this main run's
  cumulative base, so it checked the same diff; `partial` means the base differs (typically the push after a failed
  main run); `none` means no run qualifies (`NO_GREEN_TREE_RUN`, `NO_USABLE_PLAN`). Plans are read newest first until
  one is `full`, so an older `full` run wins over a newer `partial` one (stacked branches after a failed main run).
- Every read shares one 25-second budget, with the usual retry. Any lookup or download error, or a spent budget, is
  `none` with `REUSE_LOOKUP_FAILED`: the lookup never fails or holds up the step, and main then runs its whole plan.
- Merged scope. With `--verified-plan` (the Changes step) in `tree` mode, a decision of `NO_GREEN_TREE_RUN` or
  `NO_USABLE_PLAN` looks further (`merged_decision`, its own 25-second budget): for each of `main`'s newest
  `MERGED_PULLS` (4) first-parent commits since the base, the pull request GitHub records as merging that very
  commit (`commits/{sha}/pulls`, `merge_commit_sha`, base `main`), a green branch run of its head's tree proven as
  above with a push plan of that tree, and the head fetched from `refs/pull/<n>/head` (`fetch_pull_head`; the branch
  is deleted on merge). Any doubt leaves that head out; a failed read keeps the heads found before it. With at least
  one head the scope is `merged` (`MERGED_ONTO_NEWER_MAIN`, the newest head's run and commit in the line), and the
  step logs `MERGED_HEADS commits=<n> heads=<n> lookup=complete|LOOKUP_FAILED`.

The step logs the decision as one line with public commit, tree and run IDs and codes only (here shortened), and on
`main` adds it to the step summary. The line keeps its `REUSE_SHADOW` name in both modes, so `metrics.py reuse`
reads it unchanged:

```text
REUSE_SHADOW {"base":"8beb…","branch_head_sha":"675e…","mode":"tree","reason":"SAME_TREE_SAME_BASE","run_id":"4712…","scope":"full","tree":"3ad0…"}
```

Its outputs always include `reuse_scope` (`none` on branches, dispatches and failed lookups), `reuse_run_id` and
`reuse_run_url`. In `sha` mode they stay `none` and empty and every other output keeps its released value, so main
behaves exactly as before tree reuse. In `tree` mode they carry the decision, a `full` run whose private check passed
also sets `private_verified`, and with `--verified-plan` the step writes the very plan document the decision read
(`full` or `partial`), or for `merged` a list of `{head, run_id, plan}` newest first (nothing for `none`). The plan
step acts on it:

- `plan.py --verified-plan <file> --verified-scope full` refuses a document without the shape of a push plan, then
  runs no Target Determinator and no baseline worktree. It still queries this commit's release catalog and recipes,
  and fails unless the branch plan's tree, base and catalog equal this commit's and its releases and recipes are among
  them. The plan is the branch plan's `main_always_groups` (each `main_always` leaf in its group, also one an
  incremental plan left out of `groups`), with its base, catalog, releases and recipes, and `release_all` read from
  main's own range (below).
- `--verified-scope partial` plans as usual, then drops the leaves the branch plan proves (`checked_leaves`: its groups,
  and its `proven` list, the leaves it left out because an earlier run of the branch had checked them at the same
  inputs), except `main_always` ones.
  Releases and recipes come from the full selection, and the selector says so.
- `--merged-plans <file>` (scope `merged`) refuses anything but one to `MERGED_LIMIT` (4) heads with a push plan
  each, plans as usual, then for each head, newest first, runs Target Determinator from that head over the leaves
  still selected that its plan proves, `main_always` ones excepted (they exist at the head, so no baseline query),
  and drops those whose inputs did not change. Releases and recipes keep the full selection. One `MERGED_REUSE
  head=<sha> run=<id> proven=<n> dropped=<n> comparison=compared|failed` line per head; a failed comparison keeps
  that head's leaves.
- With scope `full` the Changes job skips the proto compatibility comparison: the branch compared the same tree with
  the same base.
- The Changes job saves the shared repository cache only on a `main` push that missed its exact (lockfile) key. A
  `full` plan analyzes nothing, so on that push the plan step passes `--verified-scope partial` instead and logs
  `REUSE_FULL_PLANS_PARTIAL`: Target Determinator fetches every repository before the save, and the leaves the branch
  proved still drop out.
- The fast lane. The Changes baseline also takes `--repository-cache-hit <value>`, the `cache-hit` of a lookup-only
  probe of that exact key (main pushes only, nothing is downloaded), and outputs `fast_lane`. It is `true` only on a
  `main` push in `tree` mode with scope `full`, an exact probe hit, and a verified plan of this tree and base that
  leaves main nothing to run or release (`plan.fast_lane_refusal`: no `main_always` leaf and so no check, no recipe,
  no release with or without an artifact, and no `Release-All` trailer over main's own range). The step logs one
  line, `REUSE_FAST_LANE=true` or `REUSE_FAST_LANE=false reason=<code>` with `NOT_MAIN_PUSH`, `SHA_MODE`,
  `SCOPE_NOT_FULL`, `REPOSITORY_CACHE_MISS`, a `PLAN_*` code or `FAST_LANE_CHECK_FAILED` (any error reading the plan
  or the trailers). Prepare private verification decides nothing and keeps its outputs. On the fast lane Changes skips
  the Bazel set-up, the Target Determinator install and the repository cache restore and save, and the plan step
  passes `plan.py --fast-lane`: the same full-scope document, written without any Bazel command and refused unless
  empty. It does not query the catalog and recipes again (this tree has the BUILD files the branch run queried, and
  an empty plan releases nothing); `releases.py select` then selects nothing and reads nothing from GitHub.
- Incremental branch plans. On a branch push the same baseline step looks through the push's first
  `INCREMENTAL_COMMITS` (12) first-parent ancestors that are not on `origin/main` for two runs of this workflow
  (`earlier_runs`). `nearest` is the first that proved a leaf, and it may be red, cancelled by this push or still
  running: a group counts once its `Bazel (<group>)` job passed, which needs each of its leaves to pass. `green` is the
  first whose `CI gate` passed, often the same one. The step writes both as `{head, run_id, plan}`, each plan with only
  the groups that passed, to the `--verified-plan` file, outputs the green commit as `verified_ancestor` (the clean VPS
  drill's question, which a red run does not answer) and logs one line, `INCREMENTAL ancestor=<nearest> run=<id>
  groups=<passed>/<all> green=<sha|none>` or `INCREMENTAL none reason=<code>` (`NOT_BRANCH_PUSH`, `NO_BRANCH_ANCESTOR`,
  `NO_PROVEN_ANCESTOR`, `LOOKUP_FAILED`). The plan step passes the file as `plan.py --earlier-runs <file>` (scope
  `none`, no `--app`). As for a merged head, Target Determinator compares the nearest commit with this one over the
  leaves its run proved, and those whose inputs did not change drop out; every other affected leaf runs. The releases
  are compared with the green commit, and those changed since it, or all without one, are `unproven_releases`. The log
  has one `INCREMENTAL_REUSE head=<sha> known=<n> unchanged=<n> comparison=compared|failed` line per commit. The plan
  lists what it dropped in `proven`, so the next push needs only this run, and main does not repeat it either.
  Releases, recipes and `main_always` leaves keep the full selection, so main's `full`, `partial` and `merged` reuse of
  this run stay sound. A failed comparison keeps everything. A push that only merged `origin/main` or fixed one test so
  reruns only what that merge or fix touched and what had not passed yet, also after a run that a newer push cancelled
  halfway (2026-12-22: 41 pushes in 16 hours repeated up to 26 runner hours of passed groups).
- Incremental private plans. Prepare private verification passes `--private-ancestor`, which outputs
  `private_ancestor`: the nearest of the same twelve commits with a push run of this workflow whose private plan and every
  private shard passed and whose private check ended by itself (`private_tests_passed`). That run may be red, since the
  pin job fails until the pinned commit is on the private `main`. The log line is `PRIVATE_INCREMENTAL ancestor=<sha>
  run=<id>` or `none` with the reasons above. The private planner gets it as `--verified-ancestor` when the pinned one
  knows the option, and keeps the private leaves affected since both the base and that commit, whichever private commit
  it pinned. A failed comparison prints `PRIVATE_INCREMENTAL_FALLBACK` and keeps them all. The checks before the plan
  (the pin, the guarded paths, the handoff files) run on every push. The Private order run takes no ancestor.
- Merged private heads. On a `main` push in tree mode whose private sources no run verified, the same option outputs
  `private_merged`: the heads of the pull requests that `main`'s newest four commits since the base merged
  (`merged_pull`) whose runs passed their private tests by the same rule and that left `main` at the base or before it
  (`planned_since`). A run plans from the commit where its branch left `main`, so one that left later never planned what
  `main` had changed until then, and without a base no head counts. It logs `PRIVATE_MERGED_HEADS commits=<n> heads=<n>
  lookup=complete|LOOKUP_FAILED`. The private planner gets each head it can fetch as `--merged-head`, compares the base
  first, and then drops the private leaves whose inputs one of the heads already had.

`releases.py select --reuse-run <id>` then decides the artifacts per kind. Worker archives come from that run only
when its `CI gate` and its one Worker archive job, `Build artifact (worker, selected)`, succeeded and every
`worker-<app>-<tree>` artifact is listed unexpired with an `expires_at` at least 24 hours away
(`REUSE_ARTIFACT_MARGIN`, so a re-run of a failed main deploy can still download it); one missing, failed, expired or
expiring archive rebuilds them all. Images and the extension come from it, under the same margin, only when its head
SHA is this commit. The outputs keep `artifact_run_id` and
`artifact_run_url` for Worker archives and add `image_artifact_run_id`, `extension_artifact_run_id` and
`extension_artifact_run_url`; `artifact_matrix` lists only the kinds main builds, all the Worker archives in one
entry (`apps` picks ci.yml's per-Worker upload steps, `builds` the targets). A failed artifact lookup prints
`REUSE_ARTIFACTS_LOOKUP_FAILED` and main builds every selected artifact. Without `--reuse-run` (scope `none`, or `sha`
mode) the exact-SHA rule decides, and every earlier output keeps its value and order (the three new ones follow them,
pointing at the same run). A `merged` run has another tree, so `tree_reusable_artifacts` refuses it and main builds
every artifact. The `CI gate` additionally requires `reuse_run_id` whenever `reuse_scope` is `full`, `partial` or
`merged`.

## Merge readiness

`merge_ready.py <head> [--main origin/main]` is the agents' check before squash-merging a green branch onto a `main`
that moved ([Merging a green branch](../../../docs/ci-cd.md#merging-a-green-branch)). It reads only local Git: whether
`main` is already in the head (`UP_TO_DATE`), whether `git merge-tree --write-tree` merges the two cleanly
(`CONFLICT` otherwise) and whether the branch and `main` changed a path in common since their merge base
(`SHARED_FILES`, renames counted under both paths, at most 20 listed). It prints one `MERGE_READY` or
`MERGE_MAIN_FIRST` line with both commits and how many commits `main` moved, and exits 0, 1, or 2 with a
`MERGE_READY_ERROR <code>` line for an unknown revision or a Git failure. No workflow runs it; `:merge_ready_test`
checks it on a synthetic repository.

With `--private-pr <n> --pin-pr <m>` it asks instead whether a private PR may merge
([public half first](../../../docs/ci-cd.md#public-half-first)), through `private_merge.py`. Reading GitHub through
`gh api`, it checks that the pin PR pins the private PR's head and that the newest `CI and deploy` run of the pin's head
is green apart from the pin job and the two jobs that gather it, `Private order` included. It prints
`PRIVATE_MERGE_READY`, `PRIVATE_MERGE_WAIT` or `PRIVATE_MERGE_REFUSED` with a fixed reason. With
`--merge [merge|squash]` (and `--message-file`, title then body) a ready head is merged in the same call, with GitHub's
`sha` guard, so nothing pushed after the decision can join it; it prints `PRIVATE_MERGED` with the merge commit.
`:private_merge_test` feeds it synthetic GitHub answers and reads the workflows' job names.

`private_handoff.py` lets a pin of an earlier commit of the PR count when the head differs from it only in handoff
notes: it compares the two trees by path, mode and object, then runs `tools/handoff/handoff_check.py` (private profile)
and `.github/scripts/doc_links.py` (mounted) on the head's files, the two private checks that read those notes. An
archive that did not change lends only its name. `:private_handoff_test` covers it on synthetic trees.

`private_merge_audit.py` asks the same question after the fact for the weekly
[CI health](../../../docs/ci-health.md) run: for each private PR merged in the window (default seven days), was there
a branch push run created before the merge that pinned the merged head (or an earlier commit of the PR that differs
from it only in handoff notes) and was green apart from the pin job, judged by the jobs that had finished by the merge
time (only jobs that started before `CI gate` count)? A head without such a run also passes when it is an ancestor of an
approved head (GitHub's comparison of the two) whose run was created, and green, before this merge; the line then ends
with `covered_by=<approved head>`. It prints one
`PRIVATE_MERGE_AUDIT ... verdict=OK|NO_PIN_RUN|NO_CHECKS|UNFINISHED|ORDER_RED|CHECKS_RED` line per merge and a summary,
reads GitHub only, and never checks merges from before the rule reached main; `:private_merge_audit_test` covers it.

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
counts decisions by mode, scope (`full`, `partial`, `merged`, `none`) and reason. For `full` scope it adds up the runner minutes of that run's public check
groups other than `cpu` and `container` (whose leaves are `main_always`), its Worker archive builds and its private test
shards, separately per mode. In `sha` mode (the shadow) they are the minutes main would have skipped; a `main_always`
leaf in another group would keep that group, so this is an upper bound. In `tree` mode main acted on the decision, so
they are the minutes it still ran: near zero, Worker archive minutes when it rebuilt them, and the whole plan after a
repository cache miss turned `full` into `partial`. For each `full` or `partial` decision it downloads the
`worker-<app>-<tree>` artifacts that both the main run and the named branch run built and compares their manifests'
`archive_sha256`, after checking that each manifest names that app and tree and matches its own archive: `match`,
`mismatch`, `invalid`, `unreadable`, `expired` when either run's artifact is listed as expired, or `unpaired` for an app
only one run built. Differences name the app and both run IDs. Only `match` and `mismatch` are evidence: the report also
counts the `full` or `partial` decisions where no digest was compared (archives expired, never built or unreadable).
Plan and Worker artifacts are kept for 7 days, so run it within a week of the pushes it should check. A step that could
not read its own tree logs it empty with `REUSE_LOOKUP_FAILED`, which counts as that reason. `--no-archives` skips the
downloads and `--json` prints JSON; it writes nothing.

`metrics.py lane` (the last 15 days by default, or `--since`/`--until`) reports the private lane's adoption from the
completed `main` push runs of CI and the Private lane runs on `main`. For CI it counts the pushes in each mode by pin
class, and whether CI's own private release or private Home artifact job still ran. A push is new mode when its
`Private release in the private lane` job succeeded, or when it lists neither that job nor any of CI's own private
release jobs, as every push does since the Private lane became the only path that releases the private application.
Each pin run is listed with the lane run its completion started at the same commit: whether that run settled,
released and redeployed Home. For the lane it counts settled, deferred, released and failed runs, Home redeploys by
the reason the `Compare Home's private inputs` log printed (`digest`, `owed`, `force_home`, or `unknown` once the log
has expired), and each deferral with the reason its `Private lane deferred` log printed and the next settled run that
replayed it.
Its criteria, the ones that led to removing CI's own private release: at least 10 new-mode pushes and none with a
private release or private Home artifact job in CI, at least 2 lane releases, and every lane Home redeploy on `digest`,
`owed` or `force_home`; it also counts old-mode pushes after the first new-mode one. It reads only job conclusions and
those two fixed log lines, names run IDs and public commit prefixes, and writes nothing except a `--save-snapshot`
outside the repository (`--snapshot` recomputes one offline).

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
python3 tools/bazel/ci/metrics.py lane --json
```

## Release-All with plan reuse

A `full` scope plan copies `base`, `release_catalog`, `releases` and `recipes` from the verified branch plan, so the
canary rule is kept. It never copies `release_all`: main computes it with `plan.release_all` over its own cumulative
base to `HEAD` and uses that value alone, exactly as a fresh plan of the same push would. A trailer that only the
squash message carries is in no branch commit, and after a squash merge one that only a branch commit carried is not
in main's range. `releases.py select` reads both keys and fails when either is missing.

See [CI/CD](../../../docs/ci-cd.md) for publication gates and runtime verification.
