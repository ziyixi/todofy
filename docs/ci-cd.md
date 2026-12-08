# CI and deployment

[Bazel](bazel.md) owns code generation, builds, tests and release artifacts. [CI and deploy](../.github/workflows/ci.yml)
selects affected targets, checks them, then publishes their artifacts on `main`. Actions owns credentials, production
locks, deployment ordering and live verification.

## Workflows at a glance

| Workflow | Runs when | What it does |
| --- | --- | --- |
| [CI and deploy](../.github/workflows/ci.yml) | Every push; manual dispatch with `app` | Selected checks and artifacts; on `main`, the selected publications and Home (with `PRIVATE_LANE=old`, the rollback, also the private application) |
| [Worker release](../.github/workflows/worker-release.yml) | Called by CI, by reconcile and by the Private lane | One Worker's locked publication, verification and receipt |
| [Private Bazel](../.github/workflows/private-check.yml), [Private release](../.github/workflows/private-release.yml) | Called by CI and by the Private lane (Private release also by Private operations) | Check and publish the pinned private source |
| [Personal cloud reconcile](../.github/workflows/personal-cloud-reconcile.yml) | After each Private lane run on `main` and each successful CI dispatch on `main` (with `PRIVATE_LANE=old`, the rollback, after each successful `main` CI instead); daily (GitHub often starts it hours late); manual | Compares infrastructure, the VPS and resource registration, and in daily and manual runs (in new mode also after the lane's own daily run) every Worker; repairs only when asked or `PERSONAL_CLOUD_AUTO_REPAIR` is on; for any other infrastructure change, prints the Infra apply `expect`; in new mode fails for a failed lane run ([Reconciliation follows the mode](#reconciliation-follows-the-mode)) |
| [Newsletter Content Config](../.github/workflows/content-config.yml) | After each successful CI of a `main` push; manual | Validates the configuration in a released image and publishes the bundle when it changed (branch CI already validated it in the candidate image) |
| [Infra apply](../.github/workflows/infra-apply.yml) | Manual only | Applies one reviewed infrastructure plan |
| [Private operations](../.github/workflows/private-ops.yml) | Manual only | Private infrastructure, k3s, publication and verification operations |
| [Private administration](../.github/workflows/private-admin.yml) | Manual only | The only workflow whose job maps to the cluster's administration user (cluster-admin): `k3s-check`, and `k3s-plan`/`k3s-apply` of the private release scope's directory, such as a new application's namespace |
| [Private lane](../.github/workflows/private-deploy.yml) | After each successful CI of a `main` push; daily; manual | `PRIVATE_LANE` unset or `new` (the default): releases the private application and redeploys Home when needed; `old` (the rollback): in shadow, plans the private release and compares Home's private inputs as the lane would, runs a read-only private check and reports `PRIVATE_LANE_SHADOW`, deploying nothing ([Private lane](#private-lane)) |
| [Website release](../.github/workflows/website-release.yml) | CI's Website deploy, the relay Worker's daily dispatch, Home's 立即同步; manual | Notion snapshot, build, deploy and verification; unchanged content is not redeployed |

| I want to | Use |
| --- | --- |
| Release normally | Push to `main`; nothing to press |
| Republish one application | CI and deploy, `app=<name>` (`all` for every release, `both` for Todofy and Mail Hero) |
| Release every Worker with a shared release recipe change | Push to `main` with `Release-All: true` (exactly; lowercase `true`) in the trailer block of the commit that lands there, the squash message for a squash merge; required when the change alters what other Workers deploy ([What runs](#what-runs)) |
| Turn off main's tree reuse | repository variable `CI_REUSE_MODE=sha` (main then reuses only an exact-SHA green branch run; delete the variable to turn tree reuse back on, [Checked artifacts](#checked-artifacts)) |
| Resume a held VPS release that CI started | CI and deploy, `app=platform` (`codex-gateway` for its own held release), `resume_vps_release` and the original `resume_source_sha` |
| Resume a held VPS repair that reconcile started | Personal cloud reconcile, `operation=resume` and its `resume_release` |
| Check or repair cloud drift | Personal cloud reconcile, `check` or `repair` (Fleet links it) |
| See the infrastructure plan | Personal cloud reconcile, `check`: its Infrastructure summary has the address table and the Infra apply `expect` |
| Apply an infrastructure change | Infra apply: `expect` from the Infrastructure summary of Personal cloud reconcile; `confirm_destructive` only for a reviewed delete, replace or forget; then reconcile `check` |
| Complete a Worker receipt | Personal cloud reconcile, `record` with `record_app` and `record_deployment_id` |
| Operate the private application | Private operations, choose `operation` |
| Change cluster-wide k3s access (the release scope, a new application's namespace) | Edit the private release scope's directory, pin it, then Private administration `k3s-plan` and `k3s-apply` |
| Calibrate the private lane's shadow | Only with `PRIVATE_LANE=old`: Private lane on `main` with `calibrate_base`, `compare_with` or `force_home` ([Private lane](#private-lane)) |
| Move the private release back to CI (the rollback), or to the private lane again | Repository variable `PRIVATE_LANE=old` (any day) and the rollback steps in [New mode](#new-mode); back to the lane with `new` or by deleting the variable, then at once a Private lane dispatch on `main` without inputs ([Reconciliation follows the mode](#reconciliation-follows-the-mode)) |
| Rehearse the private lane on a branch | Private lane dispatched on that branch, with `force_home` or `compare_with`; nothing releases or deploys |
| Repeat a private lane run | Dispatch Private lane on `main`, or `Re-run all jobs`; never `Re-run failed jobs`. A run that deferred its release (`busy`) is replayed by the lane's daily run (15:23 UTC) or a dispatch |
| Update the website from Notion now | Home's 立即同步 |
| Recover or rebuild the website | Website release, `recovery` or `bootstrap` |
| Change Newsletter content | Edit `newsletter/content-config/` and push to `main`; after its CI passes, Newsletter Content Config publishes it when the bundle changed |
| Send the daily Newsletter | Nothing in Actions: the k3s `newsletter-daily` CronJob runs at 07:00 America/Los_Angeles |
| Know a delivery is done | CI for the `main` SHA is green (`CI gate`; its release jobs verify each Worker they publish), then the Private lane run at that SHA succeeded with `Private lane settled`, then the Personal cloud reconcile that lane run started (same SHA, not skipped because `main` moved on) passed, including Require resolved infrastructure drift and Require the private lane result; after a CI dispatch, the reconcile after that CI run. With `PRIVATE_LANE=old` (the rollback): CI green and the reconcile after CI at that SHA |

Beyond the reconcile's routine repair, Infra apply is the only write of `infra/` resources; see the
[infra README](../infra/README.md#apply-p4).

## Application entrypoints

Each application root BUILD exposes:

- `//tasks` (equivalently `//tasks:tasks`): the complete compiled release archive.
- `//tasks:check`: the application's test closure. Internal Worker/frontend targets stay inside the app.
- `//tasks:config`: committed deployment configuration and migrations.
- `//tasks:release`: the archive and the actual scripts/workflow used to publish it.

The same convention applies to the other applications. Recall has independent Worker and extension release inputs;
Website separates its prepared-content export from the relay Worker. Shared packages expose libraries and checks.
Building a configuration target never applies infrastructure or changes a running service.

## What runs

The Changes job discovers public `:check` facades and tagged release inputs. Fixed Target Determinator compares their
Bazel dependency graphs with the selected Git base. CI runs the affected **leaf tests**, grouped by Node, Python,
browser, workerd (three shards balanced by recorded duration), CPU, container and generic checks. It does not run an
entire app because one test file changed.

Release targets include their production code, assets, static configuration and the publication scripts they use.
A test-only change does not publish the app. A deployment-script change selects its actual users, except the shared
Worker release recipe below. Independent units, including Recall's ZIP and Website's relay, remain separate. There is
no second path-to-application dependency map.
Markdown is not an input of the whole-repository audit (`//:repository_audit_files`). Every package's `.md` files go
to its `doc_audit_files` instead, and `//:repository_doc_files` feeds only `//.github/scripts:docs_test`. That test
keeps the documentation checks: migration names, documented `wrangler dev` commands, the docs/history.md rollback
note, the account-ID and email scan of infra's docs, and the private-name scan (word and substring) of every
document. Editing HANDOFF.md, `handoff/` or the handoff archives selects only `docs_test` and `//handoff:check`,
never a release. The private submodule runs the same check on its own handoff files with `--profile private`. Other
documentation selects `docs_test` plus the app tests that read that document (for example Home's design and limits
docs, `mailsort/docs/backup.md` and the ops-v1 contract README). Some Markdown is still a release input, such as
Newsletter's content and prompt files, so run `bazel query "rdeps(//..., <file label>)"` before treating a
documentation change as release-free.

The shared Worker release recipe is a facade of its own, `//tools/cloud-release:worker_recipe` (tag `recipe:worker`):
`worker-release.yml`, the setup, prepare and deploy actions, the release probes, cf-guard and the shared deploy and
secret helpers. No Worker release depends on it; each of the 14 names it with a `recipe-user:worker` tag. When a `main`
push changes it, only its canary, Newsletter console (`recipe-canary:worker`), really releases for it. Every other
user that is not releasing for its own change runs the recipe's read-only `check_only` preflight in
`Recipe check (<app>)` after the gate, and every other Worker deploy of that run, Home included, waits for all of
those checks. A commit in the cumulative range whose trailer block holds exactly `Release-All: true` releases all 14
Workers instead and runs no check. A dispatch releases what it names and ignores both.

A failed or cancelled check holds those 13 deploys, and with them the VPS rollout when a selected Fleet or Model Router
deploy is held and the Codex gateway rollout when a selected Fleet deploy is held, and it fails the run, so the next
`main` push still has the recipe change in its cumulative diff and repeats the canary and the checks. The canary, the
gate and the private release do not need the check to pass (the canary and the private release still start only after it
finishes, through the VPS rollout and the Worker deploys they follow): after a recipe-only change the private release
can still follow the canary while Home waits for the check, and a Worker that was releasing for its own change and is
held by a failed check holds the private release as well.

The check is narrow. It proves that each user's `prepare` and `preflight` still pass under the changed recipe and that
no user needs a manual change, and it passes when a user's committed configuration differs from live in a way a release
would update. For Model Router it also runs the read-only owner-connection check every Model Router release runs, and a
missing connection fails it. It runs none of the shared deploy and secret helpers, the prepare and deploy actions'
steps, cf-guard, the release probes or `assets-session-retry.sh`. So a recipe change needs `Release-All: true` when it
changes what the other Workers deploy (a var or secret the shared helpers produce, a deploy flag), or when it touches
code or a branch the canary does not run. The canary injects only `BUILD_SHA`, names its owner, uses only the `strict`
guard, deploys static assets and declares no D1 or Durable Object migrations, so it leaves out, among others: D1
migrations before the deploy (Links, Mail Hero, Model Router, Tasks), a deploy without static assets (Personal MCP,
Storage), `production: 'false'` and the private catalog step (Home), no bundle budget or no Access paths (Personal MCP),
the owner taken from the app's own secret map (`owner: null`, Tasks), the `zeros` and `required` guards (Links, Tasks,
Watch; Mailsort, Recall, Personal MCP), `secrets` rows (Fleet), `ownerOnly` secrets (Mailsort, Recall), a toggle var
(Mailsort), `BUILD_TREE` (Tasks), Durable Object migrations, and the Todofy and Website relay release actions, which use
neither shared action. When unsure, add the trailer. Without it those Workers keep their previous deployment until they
next release for a change of their own. A repair is no substitute: it runs only for a Worker that drifted, and it
combines the last verified source's helpers, cf-guard and probes with current `main`'s workflow, actions, `control.py`
and `assets-session-retry.sh`, so it would apply a changed action step or deploy flag to old source. Put the trailer in
the trailer block of the commit that lands on `main`: for a squash merge that is the squash commit's message, and a
trailer that only a branch commit carried is not certain to survive the squash.

On branch pushes, never on `main` or a dispatch, the Changes job also runs `tools/handoff/merged.py`: it refuses a
handoff file that names a branch already merged into or deleted from `origin`, and a handoff file the branch changed
that names another branch (deleting or archiving one is allowed). It reads only the fetched `origin/*` refs, with no
token or extra permission, so another branch's state can fail a branch run but never a deploy.

A branch compares with its merge base against `origin/main`. A `main` push compares with the newest successful main
workflow ancestor, so a failed publication remains in the next cumulative release diff. A manual dispatch checks the requested applications plus shared contract/tool/infrastructure roots, then selects
the requested publications. `all` checks the full graph. `both` means Todofy and Mail Hero; `all` means all declared
releases. Newsletter and Platform keep their paired image publication and VPS rollout.

Tests use Bazel's cache, which only `main` pushes save. CPU checks always execute when selected. Container probes,
provider verification and live publication checks execute each time; cached unit tests do not substitute for them.
Browser archives, Python/Node interpreters, generators, dependency resolutions and OCI bases are pinned.
Ubuntu/Docker integration setup remains an explicit CI environment requirement.

## Private checks

The reusable [Private Bazel](../.github/workflows/private-check.yml) workflow runs alongside public checks and is
required by `CI gate` for builds with private access. It checks out the exact `private/` gitlink recorded by the
parent revision, then builds `@private//:private` and tests `@private//:check` from the parent repository. Push the
private commit before updating the parent gitlink, and land it on the private repository's `main` before the parent
change merges. The private release, the private catalogue step and a `main` run of these checks (whose caches
production restores) check out a private commit only when it is already on that `main` and otherwise stop with
`PRIVATE_CHECKOUT_NOT_ON_MAIN`. A branch push builds and tests any pushed commit, and its `pin` job fails with the
same code until the commit is on the private `main`, so `CI gate` stays red before the merge rather than after it.
Land the private change, then re-run the failed jobs; on a `main` run that already failed this way, land it or merge a
re-pin to a later commit on the private `main`. Fork builds without private access skip this job; public checks
use the same public graph without an initialized submodule. On branch pushes the plan job also runs the pinned private
revision's deny-list over HANDOFF.md, `handoff/` and the handoff archives; it prints only path:line and a rule id, and
a revision without it is skipped.

The `private/` gitlink only moves forward. Right after it imports the base's private history, the plan job checks that
the base's own gitlink is the pinned private commit or one of its ancestors (`Require the pinned private revision
forward of the base`) and prints `PRIVATE_PIN_FORWARD`. CI's private check passes `forward: when-base`: a pin that
does not descend from its base's gitlink (a revert of a gitlink move, or a commit off that history) fails with
`PRIVATE_PIN_NOT_FORWARD`, on a branch push (base: the merge base with `main`) and on `main` (base: the newest
successful `main` push) alike, while a run without a base (a dispatch) or whose base pins none prints
`PRIVATE_PIN_FORWARD_NO_BASE`. The Private lane's plan passes `forward: required`, which also refuses a base without a
gitlink (`PRIVATE_PIN_BASE_MISSING`), and `require_on_main: true`, so it checks the pinned commit out only from the
private `main` (`PRIVATE_CHECKOUT_NOT_ON_MAIN`), on a rehearsal's branch too. A value that is not a full lower-case
SHA, or a `forward` other than `when-base` or `required`, fails with `PRIVATE_PIN_INPUT_INVALID`; the default `''`
skips the check. To undo a private change, pin a new private commit that reverts it; never move the gitlink back.

The plan job also checks the guarded paths of the pinned private ops policy against this tree: every guarded-path
entry must still cover a tracked file of the parent or of the pinned private checkout, and a file renamed or moved
since the comparison base must stay covered. It uses Home's path semantics (`coversPath`) and first runs the
synthetic cases in `dashboard/worker/test/fixtures/guarded-path-cases.json`, which Home's guardrails test reads too.
The log shows only `GUARDED_PATHS_OK` or a fixed code with a count (`GUARDED_PATHS_MISSING`,
`GUARDED_PATHS_UNCOVERED`, `GUARDED_PATHS_SEMANTICS_MISMATCH`, `GUARDED_PATHS_CHECK_FAILED`). A pinned revision from
before the check is skipped (`GUARDED_PATHS_CHECK_SKIPPED_OLD_PIN`); a later one without it fails
(`GUARDED_PATHS_CHECK_MISSING`). So a pull request that renames, moves or removes a guarded file, or changes the path
semantics, pins the matching private change in the same pull request: that is a full private release, merged on a
weekday. The step names the private commit that added the check (`GUARD_SINCE`); a pinned revision that carries the
check without that commit in its history fails (`GUARDED_PATHS_GUARD_SINCE_STALE`), since the commit was rewritten or
squash-merged, so the pull request that pins such a revision updates `GUARD_SINCE` too.

The private check job restores the shared repository and Bazel action caches and saves its compacted action cache on
`main` pushes (just like public checks) so unchanged builds and tests hit the disk cache. Planning runs once in the
`plan` job and hands its selection to the test shards so shards skip repeated Target Determinator work. The shards
receive the positions of the selected tests in the private test list, not their names: the plan job runs the planner's
own query (`bazel query 'tests(@private//:check)'`) and uploads only an index of those positions with the list's size
and digest (`tools/bazel/ci/private_target_index.py`, artifact `private-target-index-<sha>`, kept 1 day). The list's
order and digest are keyed (HMAC-SHA256) with the pinned private checkout's tree id, which only the index script sees,
so the positions mean nothing without a private checkout. Each shard runs the same query, refuses a list with another
digest and takes its share of the selection in the planner's order, the same round robin as before. The query's output
stays in a runner file that the step prints only when the query fails (`PRIVATE_TARGET_QUERY_FAILED`), and the query
stops at the test steps' deadline. A shard re-run downloads that index, so after a day re-run all jobs of the run (the
plan job uploads a new index), not only the failed shard.

Private Bazel output in the public log is limited to failures. Bazel names private targets even when everything
passes, so the build, the tests and the pinned rollback drill write their output to a runner file that the step
deletes: a passing step prints none of it (the drill only its own fixed-code notices and warnings,
`<PREFIX>_ROLLBACK_DRILL_<CODE>`), a failing one prints all of it, failing tests' logs included
(`--test_output=errors`), and keeps its exit status. The target list, progress lines, result paths and per-test
summary are also switched off. Each shard prints its target count and a digest of its list
(`PRIVATE_SHARD <i>/<n> targets=<count> list_sha256=<12 hex>`). A failing private test is retried up to twice
(`--flaky_test_attempts=3`). Retries can make a hanging test outlast the job's 35-minute limit, whose cancellation
would print none of the captured output, so Bazel and then the drill stop at a deadline 31 minutes after the job
starts, as recorded by the job's first step (an interrupt, then a kill a minute later). The step then prints the
captured output and, because Bazel prints a test's logs only once all its attempts end, the logs of the test attempts
that failed during the step (`test_attempts/attempt_<N>.log`), then `PRIVATE_DEADLINE_REACHED` and the summary, and
fails; every test the interrupt stopped is listed as `PRIVATE_TEST_NO_STATUS <hash> attempts=<n>`. A command killed
before the deadline prints its captured output and `PRIVATE_COMMAND_KILLED`, no attempt logs. From Bazel's build
event file, `tools/bazel/ci/private_test_summary.py` prints
`PRIVATE_TEST_COUNTS targets= passed= flaky= failed= timeout= other= retried=` and one
`PRIVATE_TEST_<STATUS> <hash> attempts=<n>` line for every test that did not pass or ran more than once, in the log
and in the job summary's "Private tests" section. A hash is the first 10 hex digits of the SHA-256 of the label
written `private//<package>:<name>`; map hashes on your own machine (the helper refuses to run in Actions):

```sh
bazel query 'tests(@private//:check)' | python3 tools/bazel/ci/private_test_summary.py --map
```

Production secrets, credentials and private deployment outputs remain protected.
Scheduled Personal cloud reconcile runs (and in new mode the one after each settled or deferred Private lane run)
compare the live private sources with the pinned gitlink (or its newest settled release).

For each selected VPS publication, the observer access job first checks and applies the canonical read-only
discovery grants through native Actions. The VPS rollout waits for both that job and the Fleet consumer, so a new
observer does not arrive before its receiver or access is ready. A refused access plan preserves the running version.

Normal private publication runs in the [Private lane](#private-lane) after CI while `PRIVATE_LANE` is unset or `new`
(the default). With `PRIVATE_LANE=old`, the rollback, it is part of the main workflow: the pinned private check uses
the same Target Determinator and its release dependency graph to select it; documentation changes do not select
publication. After the gate and selected public publications pass,
[Private release](../.github/workflows/private-release.yml) runs, then Home publishes once. A private-only selection
builds Home's public archive without private credentials. Branch checks never deploy. An explicit `all` dispatch
follows the same order; app-specific dispatches retain their scope.

Private release takes `require_current_main` (default false). When it is true, the release job's first step, inside
the `private-production` lock and before any checkout or private action, reads `main`'s head (up to three times) and
prints `PRIVATE_RELEASE_MAIN_CURRENT` only when it is still the caller's commit; otherwise it fails with
`PRIVATE_RELEASE_MAIN_MOVED` (`PRIVATE_RELEASE_MAIN_UNAVAILABLE` when GitHub does not answer). The Private lane's
release passes true, and Private operations passes it for `release` only; CI's callers (the rollback's private release
and Observer workload access) and every other operation keep the default. So a release that waited for the lock while
`main` moved on, or a re-run of an old run, never puts an older pin back.

Actions prints each step's env, `with` and `run` text in the public log and masks only secrets, so every value the
private release reads (its deploy settings `PRIVATE_DEPLOY_VARS` and the cluster CA `K3S_CLUSTER_CA` among them) is a
`production` secret, never a repository variable; a test keeps every variable a workflow reads on a reviewed list of
public switches. `release`, `finish-worker` and the migration cutover and rollback refuse to start without either
setting (`PRIVATE_DEPLOY_VARS_MISSING`, `K3S_CLUSTER_CA_MISSING`); deploy settings meant to be empty are `{}`.

The private release's own output stays in a runner file too; the public log gets fixed codes only, among them the
deduplicated `PRIVATE_DIAGNOSTIC=<phase>,<source>,<code>` notices of `tools/bazel/ci/private_diagnostics.py`. A
dependency read or registry login that the private release retried after a transient failure appears as
`PRIVATE_DIAGNOSTIC=RELEASE,RETRY,<DEPENDENCY>_<OPERATION>_<REASON>` (for example `REGISTRY_READ_HTTP_503`), built only
from fixed words: dependency `github`, `registry`, `cloudflare`, `collector`, `worker` or `other`; operation `read` or
`login`; reason `http_429`, `http_500`, `http_502`, `http_503`, `http_504`, `connection`, `timeout` or `command`.
A run prints each distinct notice once however often it retried, so measure retries as runs with at least one
`PRIVATE_DIAGNOSTIC=RELEASE,RETRY` notice. The projection does nothing until the pinned private revision reports
retries. The private cluster session reports the fixed scope it ran with as `PRIVATE_DIAGNOSTIC=K3S,SCOPE,<SCOPE>`
(`ADMINISTRATOR`, `REHEARSAL` or `RELEASE`, described in the private repository's K3s README) and each failed cluster
command as `PRIVATE_DIAGNOSTIC=K3S,FAILURE,<OPERATION>_<REASON>`, again from fixed words only (for example
`PATCH_PERMISSION`); nothing appears until the pinned private revision reports them.

Home's release and resource reconciliation generate their private catalogue (Home also its compiled ops policy) from
the newest released private source on the selected source's history: the private commit of the newest successful
private deployment record that a workflow wrote for that source or one of its ancestors, whose gitlink pins that
commit (`.github/scripts/private_source.py`; no such record, or one that is malformed or pins another commit, fails
with a fixed `PRIVATE_SOURCE_*` code). Home's receipt records the commit as `private_sha`, and a repair restores its
receipt's own private inputs (the selected source's exact gitlink for a receipt from before that field). The pull
request gate of the private check still checks the pinned gitlink's compiled policy.
The temporary file stays on the runner, is validated by Home's parser and is deleted afterwards. No catalogue
Secret update or second Home dispatch is required. Private source, configuration and build output remain outside
public artifacts and logs; public logs carry private target names only in the output of a failing private check step
(see above). Successful publication records its verified identity through GitHub Deployments.
The main-only `Private operations` workflow remains available for recovery and explicit operating commands.
Private infrastructure has its own reviewed plan/apply path; public resources keep their existing publication and
reconciliation owners.

## Private lane

[Private lane](../.github/workflows/private-deploy.yml) is where the private release runs after CI. The repository
variable `PRIVATE_LANE` is the switch:

- unset or `new` (the default): CI leaves the private release, and Home's redeploy after it, to the lane
  ([New mode](#new-mode)). Deleting the variable keeps new mode.
- `old` (the rollback): CI releases the private application and Home exactly as described above, and the lane runs in
  shadow ([Old mode: the shadow](#old-mode-the-shadow)).
- anything else: CI's Changes job and its gate fail with `PRIVATE_LANE_MODE_INVALID`, so nothing deploys until the
  value is corrected.

Set `old` only to roll back (the steps under **Rolling back to old mode** in [New mode](#new-mode)); after returning to
new mode, dispatch Private lane on `main` without inputs right away. Personal cloud reconcile follows the same
variable: in new mode it runs after the lane instead of after CI's push runs, a failed lane run fails it, and Home's
reconcile alert reports that.

The variable is read when a run starts: by CI's `Read the private lane mode` step, by the lane's `select` step (the
lane's concurrency group also reads it, only to keep an old-mode daily run out of `main`'s group), and by Personal
cloud reconcile's `Select current main and requested operation` job (its job-level condition and its `standing` step)
and its private revision check. Every later job of a CI or lane run reads the mode those steps wrote, so the run keeps
the mode it started with, while a reconcile follows or skips a completed run by the mode in force when the reconcile
starts. Change the variable only with no CI or lane run in flight. To see which path a run took:

- CI's Changes log prints `PRIVATE_LANE_MODE mode=<old|new>`. In an old-mode run on `main`, `Private deploy` and
  `Build Home artifact for private publication` run as before and the two private lane jobs are skipped. In a new-mode
  `main` push `Private release in the private lane` succeeds and those two are skipped.
- The lane follows CI push runs only (a dispatch's completion does not say which application it deployed), so a
  new-mode CI dispatch of `all` releases nothing private, marks nothing and defers nothing: its `Dashboard deploy`
  reads the released private source. A pinned source that is not released yet goes out with the next push, the daily
  run or a lane dispatch on `main`; to publish the private application again, use Private operations `release`.
- In a new-mode push Changes also prints `PRIVATE_LANE_PENDING pending=<b>`: whether the pinned private source is not
  released yet (a failure to read the released source counts as pending). When nothing is pending, Home's own changes
  still deploy in CI's `Dashboard deploy`. When something is, `Defer Home to the private lane` runs instead and the
  lane redeploys Home after the private release, so Home's registration and compiled ops policy change together with
  the private release, as they do in old mode.
- A lane run started by CI takes that CI run's mode (new exactly when its `Private release in the private lane`
  succeeded), so one CI run's release never goes to both paths. A release the lane deferred, or whose lane run never
  ran or was replaced, before a switch back to `old` goes to neither: old-mode CI plans from the newest green `main`
  push run, which a new-mode run is, and the old-mode daily run does nothing. The rollback steps below find and
  repair it. The daily run and a dispatch on `main` read the variable. `select` prints `PRIVATE_LANE_SELECT
  mode=<old|new> proceed=<b> reason=<reason> ...`.

The lane starts when a `CI and deploy` push run on `main` succeeds at `main`'s current head (any other completion,
including a pull request's or a fork's, skips every job), daily at 07:23 PST / 08:23 PDT, and on a manual dispatch.
Runs on a ref share one concurrency group: a running one is never cancelled, and a newer one replaces a pending one,
which it covers because it works from what is released when it runs. A run that can neither release nor redeploy
Home (a CI completion it skips, the daily run in old mode, a calibration dispatch) takes a group of its own, so it
never replaces a pending run.
Its `select` job (`.github/scripts/private_lane.py`) stops the run with `proceed=false` when `main` no longer points at
the run's commit (`superseded`), when a newer CI push run on `main` is queued or in progress (`ci_busy`; that run's own
success starts the lane again) and, in old mode, on the daily run (`old_mode_schedule`). Otherwise it reads the run's
private gitlink, the newest released private source, Home's receipts and, in new mode, whether Home is owed a deferred
deploy. `plan` runs Private Bazel's plan (verified, so no private tests run; skipped when the base is the source
itself), and `home` generates Home's private catalogue and compiled ops policy from the lane's private commit and from
the one Home ran before, compares their SHA-256 digests on the runner and removes the files; `home-artifact` builds
Home's archive when Home is to be redeployed. Every input and failed GitHub read fails with a fixed `PRIVATE_LANE_*` or
`PRIVATE_SOURCE_*` code, and the log shows only these codes, booleans and SHAs.

### Old mode: the shadow

In old mode (the rollback) the lane releases and deploys nothing. It plans from the newest released private source
as it stood before the triggering CI run (the shadow base) and compares Home's inputs from the newly released private
commit with those Home ran before that run.

A read-only private check runs through Private release with fixed inputs, only after a CI run on `main`, outside the
weekly freeze (Saturday 16:00 to Sunday 06:00 America/Los_Angeles; `select` reports it as its `freeze` output, and this
check is all it still holds), and only when `select` answered `reason=ready` in the same run attempt. The check takes
the private release lock (the `private-production` concurrency group) that CI's Private deploy and Observer workload
access, the lane's release and every Private operations run also take, and GitHub keeps at most one waiting entry per
lock, cancelling it when another entry arrives. So while any other CI run on `main` (of any event, older ones included)
or any Private operations run is queued, waiting or in progress, `select` answers `private_busy`: the shadow runs and
the check does not. A short window remains between `select`'s reads and the check joining the lock: an entry that starts
waiting in it can still be replaced by the check, and a waiting check is replaced by the next entry, which ends that
lane run cancelled through no fault of the lane.

The `report` job prints one line:

```text
PRIVATE_LANE_SHADOW old_release=<b> lane_release=<b> old_home=<b> lane_home=<b> truth_home=<b> agree=<b>
```

- `old_release`: CI released the private application for this event (a release newer than the shadow base);
  `lane_release`: the lane's plan selects a private release.
- `old_home`: CI redeployed Home in that run; `lane_home`: Home's private inputs differ, so the lane would redeploy
  Home; `truth_home`: Home's private inputs really changed over the CI run (`false` on a dispatch, `unknown` when
  Home's receipt after the run names neither compared commit).
- `agree`: the two release decisions match and the lane redeploys Home whenever its private inputs really changed (a
  redeploy that changes nothing still agrees). Agreement is a notice and a disagreement a warning; the shadow never
  fails a run for it. An unfinished plan or comparison fails `report` with `PRIVATE_LANE_SHADOW_INCOMPLETE`.

A dispatch on `main` in old mode calibrates the shadow: `calibrate_base` (a full public commit on `main`'s history)
plans from that commit instead, `compare_with` (a full private commit on the private `main`) compares Home's inputs
with that commit instead of the released one, and `force_home` treats Home's inputs as changed, so its archive is
built. No dispatch runs the private check.

### New mode

`plan` starts from the released parent (the public commit of the newest released private source). `admit` then
decides whether this run may release now and prints `PRIVATE_LANE_ADMIT go=<b> reason=<reason>
release_required=<b> attempt=<n>`:

- `superseded`: `main` no longer points at the run's commit; the newer commit's run takes over.
- `ci_not_green`: the newest completed CI run at the commit did not succeed.
- `busy`: a release is needed while another CI run on `main` or a Private operations run is queued, waiting, pending,
  requested or in progress.
- `ready`: go. A run whose plan selected no release is not held by a busy lock, so Home's redeploy is not either.

`admit` no longer defers a release for the weekly freeze: a needed release goes ahead in it, and `busy` is the only
deferral. `freeze` stays a value the lane's deferral and settle jobs and `metrics.py lane` accept, but `admit` no
longer answers it.

On `ready`, the lane's `Private deploy` runs Private release with the gitlink at the run's commit and CI's permissions
and secrets, only on `main`, only when the plan selected a release and only in the attempt `admit` decided in. Once it
holds the private release lock it first requires `main` to still be the run's commit (`require_current_main`, see
[Private checks](#private-checks)); a release refused with `PRIVATE_RELEASE_MAIN_MOVED` fails `Private lane settled`,
and the next lane run on a green `main` commit releases: the newer commit's lane run once its CI push run succeeds,
or the daily run or a dispatch on `main` once `main`'s CI is green (until then `admit` answers `ci_not_green`;
Private operations `release` dispatched on `main`'s head releases meanwhile). `home` then compares Home's inputs
against R: the gitlink when this run released it, otherwise the newest released private commit. Home is redeployed
(`home-artifact`, then the lane's `Dashboard deploy` through the Worker release recipe, which requires `main` to still
be the run's commit and CI to have succeeded there) for one of these reasons:

- `owed`: a CI run on `main` after the commit of Home's receipt and up to the run's commit (of the 30 newest, by the
  checked-out history) ran `Defer Home to the private lane`. Home also counts as owed when the 30 newest runs do not
  reach the commit of Home's receipt, or that commit is not on the run's history;
- `digest`: R's catalogue or compiled policy differs from those of Home's current private commit;
- `force_home`: the dispatch asked for it.

`home` prints `PRIVATE_LANE_HOME redeploy=<b> reason=<owed|digest|force_home|current>`. `Private lane settled` checks
that every step the run needed succeeded (the plan, `admit`, the release when one was selected, the comparison against
the post-release R, Home's archive and deploy when Home was redeployed) and prints `PRIVATE_LANE_SETTLED release=<b>
redeploy=<b> home=<reason>`; anything else, a failed or cancelled release included, fails it with
`PRIVATE_LANE_NOT_SETTLED`. A run `admit` deferred prints `PRIVATE_LANE_DEFERRED reason=busy` from `Private lane
deferred`, and neither a deferred nor a superseded run settles: the next CI run on `main`, the daily run or a
dispatch on `main` picks the release up. A failed lane run fails the reconcile that follows it
([Reconciliation follows the mode](#reconciliation-follows-the-mode)).

`calibrate_base` and `compare_with` belong to the shadow and to rehearsals: a new-mode dispatch on `main` with either
fails with `PRIVATE_LANE_INPUT_SHADOW_ONLY`, and neither ever reaches the release or Home's deploy.

A dispatch on any other ref is a rehearsal: the new-mode logic for that ref's commit (`plan`, `admit` without the
`superseded` check, `home`, Home's archive and `settle`), while the release and Home's deploy need `main` and are
skipped. Its plan, like any lane plan, needs the ref's pinned private commit on the private `main` and forward of the
released one. Its settle line is `PRIVATE_LANE_REHEARSED go=<b> release=<b> redeploy=<b> home=<reason>`. A rehearsal
with `compare_with` calibrates the digest comparison, so it never counts Home as owed and compares Home's inputs
(`digest` when they differ). Without it the owed rule applies to the branch's history as it would to `main`'s, so a
branch that does not hold the commit of Home's newest receipt reports `owed`.

**Replaying a run.** A run `admit` deferred (`busy`) is replayed by the lane's daily run (cron
`23 15 * * *`, 15:23 UTC, which GitHub often starts late) or by a dispatch of the lane on `main`; the next CI push run
on `main` also picks it up. To repeat a run, dispatch the lane on `main` or use `Re-run all jobs`; both decide afresh.
Never use `Re-run failed jobs` on a lane run: it keeps the earlier `admit` answer, so the release and Home's deploy are
skipped and `Private lane settled` fails. A red CI run does not start the lane; fix it by re-running its failed jobs,
and its success starts the lane again.

**Recovery keeps Home's registry and policy with the release.** Home generates its registration and compiled ops policy
from the newest released private source, and in new mode Home deploys from the lane whenever the pinned source is not
released yet. If the lane's release fails, Home keeps the registration and policy of the private source that is
actually running, and its deferred deploy stays owed. Once the cause is fixed, a fresh dispatch on `main` releases and
then redeploys Home (`owed` or `digest`); if only Home's deploy failed, the same dispatch finds nothing to release and
redeploys Home.

**Residual overlap.** `admit` refuses while another CI run on `main` is in flight, but a push that lands after `admit`
can still run its own VPS deploy while the lane's private release rolls out. The two are not serialized.

**Rolling back to old mode.** `old` is the rollback; the owner may set it on any day.

1. The owner sets `PRIVATE_LANE=old`.
2. Wait until every CI and lane run that started before the change has finished.
3. Compare the released private source at `main` (`python3 .github/scripts/private_source.py released --source-sha
   <main SHA>`, with `GH_TOKEN` and `GITHUB_REPOSITORY` set) with `main`'s gitlink (`git ls-tree <main SHA> private`),
   and the `private_sha` of Home's newest receipt with that released commit. Also check whether any CI run on `main`
   after the commit of Home's newest receipt ran `Defer Home to the private lane`: Home's own changes then waited for
   the lane too.
4. If the release is behind: dispatch Private operations with `operation=release` (a fresh dispatch, never a re-run;
   a re-run once `main` has moved fails with `PRIVATE_RELEASE_MAIN_MOVED`), then CI and deploy with `app=dashboard`.
5. If only Home is behind (its receipt's `private_sha` is not the released commit, or a run deferred Home): CI and
   deploy with `app=dashboard`.

To remove a change to the lane or to its default as well, set `old` and follow the steps above first, then revert the
change. Unset means new, so leave `old` set until the revert has landed.

### Reconciliation follows the mode

Personal cloud reconcile reads the same `PRIVATE_LANE` variable, with the same default (`new` when unset), when each
of its runs starts, and its `Select current main and requested operation` job decides at job level which completions
it follows, so every other one concludes `skipped` and Home passes over it:

- `new` (the default): each Private lane run on `main` that concluded `success`, `failure`, `timed_out`,
  `startup_failure` or `cancelled`, and each successful `CI and deploy` run on `main` the lane does not follow: a
  dispatch (one application's or every application's publication, or a held VPS release resumed). A CI push
  completion is skipped; the completion of the lane run it starts is followed instead.
- `old` (the rollback): each successful `CI and deploy` run on `main`, as before the lane. A Private lane completion
  is skipped.

A completion is followed or skipped by the mode in force when its reconcile starts, not by the mode its run took, so
the variable changes only with no CI or lane run in flight.

What a lane run on `main` decided, from its own jobs: it **failed** (it failed, timed out or never started, or it was
cancelled after `admit` answered), it **settled** or **deferred** (`Private lane settled` or `Private lane deferred`
succeeded), or it is **still running past `admit`**, so its own completion decides. Any other run decided nothing: it
skipped every job, `select` stopped it, `admit` found it superseded, it ran in old mode, it was cancelled before
`admit`, or it is still short of `admit` (its `select` may yet skip or stop it).

For a lane run the job runs `.github/scripts/private_lane.py reconcile`, which prints `PRIVATE_LANE_RECONCILE
result=<success|failure|ignore> reason=<reason>`:

- `success`: `Private lane settled` (`settled`) or `Private lane deferred` (`deferred`) succeeded and the newest
  completed CI run at the run's commit is green. The run then reconciles as one after CI does, from that commit while
  it is still `main`'s head; after the lane's own daily run it also compares every Worker, as the daily run does.
- `failure`: the run failed (`failure`, `timed_out`, `startup_failure`, or `cancelled` after `admit`) and no newer lane
  run on `main` has decided since. Also `standing`: the newest lane run on `main` that decided failed, and this run is
  an older failed run or one of those passed over below. Nothing else runs, and `Require the private lane result`
  fails with `PRIVATE_LANE_FAILED`.
- `ignore`: a failed run after which a newer lane run settled, deferred or got past `admit` (`newer_run`), and, while
  no failure stands, a run superseded at `admit` (`superseded`), an old-mode run (`shadow`), one `select` stopped
  (`stopped`), one cancelled before `admit` (`not_proceeded`), one running again (`running`), or a settled or deferred
  one whose commit's newest CI run is no longer green (`ci_not_green`). Such a run compares nothing, and its reconcile
  concludes `success` (not `skipped`), like the reconcile of a CI run on `main` that a newer push superseded (`A newer
  main revision exists`); Home counts it as a successful reconcile. While a lane failure stands, the answer is
  `failure` (`standing`) instead.

The daily run and a run after a CI completion run `private_lane.py standing`, which prints `PRIVATE_LANE_STANDING
mode=<old|new> failed=<b>`: in new mode, when the newest lane run on `main` that decided failed, they still compare
everything and `Require the private lane result` fails them too. So once a lane run fails, the reconcile stays red
until a lane run settles or defers, and no reconcile run that compares only infrastructure clears it. Old mode reads
nothing there.

A lane run whose `admit` answered `ci_not_green` (the newest completed CI run at its commit, push or dispatch, did not
succeed) fails `Private lane settled` and so fails the reconcile as well. Make that commit's CI green first (re-run the
failed jobs of its push run, whose success starts the lane again, or dispatch CI there successfully), then dispatch
the lane on `main`.

Home watches Personal cloud reconcile, not the lane: a failed lane run raises `actions_reconcile_failed`. Home reads
one watched workflow per 30-minute refresh, so the alert comes up to about 90 minutes after the lane run ends, and the
next successful reconcile clears it (in new mode once a lane run settled or deferred). Every completed `CI and deploy`
run on `main` also creates a Private lane run (one that skips every job when the lane does not follow it), and each of
the two starts a reconcile run, most of them `skipped`. Home reads the newest 10 completed reconcile runs on `main` and
passes over skipped ones, so a failed reconcile Home has not read yet drops off that page after five CI completions on
`main` between two of its reads, where before the lane it took ten; Home then keeps the state it had.

The private revision check probes each enabled anonymous `/healthz` that the private catalogue registers on its own
Worker domains. An answer that names `worker_sha` or `collector_sha` must carry both. A JSON answer (200 or 503) that
names neither comes from another private service, which is released on its own outside the private release, and is
left out; when no answer reports the identities, the check fails with `PRIVATE_REVISION_PROBE_MISSING`. A service that
does not answer with JSON still fails it with `PRIVATE_REVISION_UNAVAILABLE`.

In new mode the private revision check (`.github/scripts/private_revision.py`, in the daily run and after each followed
lane run) counts the pin as settled only when the newest lane run on this `main`'s history whose `Private lane settled`
succeeded is at a commit that pins the current gitlink (and, when the live sources are still the newest release, on that
release's history), even when the live sources already match the pin. Short of that, a deferral of this pin
(`PRIVATE_REVISION_RELEASE_DEFERRED`) and then a CI or lane run in flight on `main`
(`PRIVATE_REVISION_RELEASE_IN_FLIGHT`) are warnings, and anything else fails with `PRIVATE_REVISION_RELEASE_PENDING`.
The deferral warning lasts 36 hours from the pin's first deferral since the settled run, however recent its newest
deferral is. Only a lane run at the pin that failed (or was cancelled after `admit` answered) after the pin's newest
deferral ends it: the release was tried after it was last deferred and did not settle. A failure between two deferrals
ends neither; the older deferral still counts, and the 36 hours still count from the first deferral since the settled
run. When the newest successful CI push run on `main` was last updated more than an hour ago and no lane run was created
since that run started, the check fails with `PRIVATE_REVISION_LANE_MISSING`. It measures the hour from the run's
`updated_at`, which GitHub also moves after the run completed (when its logs are deleted, for one), so a later value
only delays the check; and it counts a lane run created at or after the run's `run_started_at` (less two minutes for the
two clocks), since the lane run a CI completion creates always comes after that run started. In old mode a CI push run
whose `Private release in the private lane` succeeded settles nothing, since it left the release to the lane.

**Returning to new mode.** Old-mode lane runs never settle, so after a rollback, once the owner sets `new` again or
deletes the variable, the private revision check fails with `PRIVATE_REVISION_RELEASE_PENDING` until a new-mode lane
run settles the current pin, even when old-mode CI released it. Make the change with no CI or lane run in flight, and
dispatch Private lane on `main` without inputs right after it, before the next daily reconcile (13:41 UTC, ahead of
the lane's own daily run). That run settles (`PRIVATE_LANE_SETTLED`), its reconcile passes and the private revision
check reports the pin settled. A lane run that fails afterwards fails `Require the private lane result` and Home's
reconcile alert until a lane run settles or defers.

## Checked artifacts

The credential-free artifact matrix builds only selected Worker archives, Linux OCI images and extension ZIPs.
Git identities enter terminal outputs; libraries and ordinary tests remain unstamped.

The `CI gate` requires Changes and every selected check/artifact group to succeed. Failure, cancellation or a skipped
required producer does not pass.

A squash merge gives `main` a new SHA with the branch's code tree (`git rev-parse HEAD^{tree}`). On each `main` push
the Changes job looks for a green branch push run of this workflow with that tree, whose run and `CI gate` succeeded,
and decides how much of it main reuses:

| Scope | When | What main runs |
| --- | --- | --- |
| `full` | That run's plan has main's cumulative base, so it checked the same diff | Only the branch plan's `main_always` leaves (CPU, container and other runner-dependent checks), without Target Determinator; base, release catalog, releases and recipes come from that plan after a check that they equal this commit's (the fast lane below checks only the tree and base). Proto compatibility is not compared again: the branch compared the same tree with the same base |
| `partial` | Same tree, another base (typically the push after a failed `main` run) | The normal plan minus the leaves that run already checked green; `main_always` leaves always run |
| `none` | No such run, or a lookup error (`REUSE_LOOKUP_FAILED`) | The whole plan, as before |

Main never copies `release_all`: it reads the `Release-All` trailer over its own range. A copied plan that fails these
checks fails Changes, and so the gate, instead of guessing. Main still publishes its own cumulative releases
and uses Bazel's test cache for whatever it runs. Only a `main` push whose lockfile key missed the shared repository
cache saves it, and `full` scope analyzes nothing, so that push plans a `full` decision as `partial`
(`REUSE_FULL_PLANS_PARTIAL` in the log): Target Determinator fetches every repository before the save, and the same
leaves still drop out.

A `full` decision that leaves main nothing to run or release (no `main_always` leaf, release, recipe or
`Release-All` trailer: a docs-only or pin-only push, or a change whose branch checks passed and that releases nothing)
takes the fast lane when a lookup-only probe finds the exact repository cache entry. Changes then skips the Bazel
set-up, the Target Determinator install and the repository cache download and save, and writes the same empty
full-scope plan without Bazel. Unlike the normal `full` path it checks only that the copied plan has this tree and
base and is empty; it does not query this commit's release catalog and recipes again to compare them, because the
tree is the one the branch run queried and an empty plan releases nothing. Its baseline step decides this before any
Bazel step and logs one line, `REUSE_FAST_LANE=true` or `REUSE_FAST_LANE=false reason=<code>` (for example
`REPOSITORY_CACHE_MISS` or `PLAN_HAS_CHECKS`); any doubt is the normal path. The lookup-only probe, the step
`Probe the repository cache key (lookup only)`, runs on every `main` push, the fast lane included. The plan
artifact, the Changes outputs (plus `fast_lane`), the gate and the private path are unchanged, and
`CI_REUSE_MODE=sha` turns the fast lane off with tree reuse.

Artifacts come from the same run. Worker archives (`worker-<app>-<tree>`) are reused all or nothing: only when every
selected Worker's `Build artifact (worker, <app>)` job in that run succeeded and every one of those archives is still
unexpired with at least 24 hours left; otherwise main builds them all. The margin keeps "Re-run failed jobs" on a
`main` deploy working, since a re-run reuses the Changes outputs and downloads the archives again. Images and the
Recall extension embed the commit, so they come from that run (with the same margin) only when its head SHA is main's
SHA, and main builds them otherwise. Image and extension publishers read their
own run IDs (`image_artifact_run_id`, `extension_artifact_run_id`), never the Worker archive run, so a main-built
image is never fetched from the branch run. With scope `none` an exact-SHA green branch run can still supply its
still-available artifacts. Missing or expired artifacts are built again instead of being treated as reusable.

The gate never weakens: every check and artifact main still selects is a required producer, and with scope `full` or
`partial` the gate also requires the reused run's ID. Prepare private verification makes the same lookup (its
`REUSE_SHADOW` line names the run); a `full` decision whose branch run passed Private Bazel marks the pinned private
revision verified (the same tree pins the same gitlink, and the same base gives the same cumulative diff), as an
exact-SHA green run already did. Private Bazel on `main` then runs verified: it still plans the private selection and
its release inputs, but does not repeat the private tests, the rollback drill, the compiled ops policy check or the
private Workers' binding check. This is the one change on the private side; `sha` mode restores exact-SHA-only private
verification. The private release, Home's private publication, observer access and production verification run as
before.

The repository variable `CI_REUSE_MODE` is the switch. Unset (or `tree`) means the rules above. `sha` turns tree
reuse off and restores the exact-SHA rule exactly: main plans the whole cumulative diff and reuses only an exact-SHA
green branch run's artifacts and private check. Any other value fails Changes with `REUSE_MODE_INVALID`, and so the
gate. Every `main` push logs its decision as one `REUSE_SHADOW` line and shows it in the Changes step summary (in
`sha` mode as a shadow nothing acts on), so the report keeps measuring it:

```sh
python3 tools/bazel/ci/metrics.py reuse --runs 20
```

Tree reuse was turned on after 7 `main` pushes in shadow: all `full` (`SAME_TREE_SAME_BASE`), would-be savings p50
3.97 and p90 29.49 runner minutes per push, and 14 of 14 compared Worker archive digests equal between main and the
branch. The lookup, the plan check and the report are described in
[CI tools](../tools/bazel/ci/README.md#tree-reuse).

Worker archives contain compiled modules, all additional text modules, complete static assets, original Wrangler
configs and migrations. The publisher verifies the source identity, checksum and original config, then uses the
existing deploy wrapper with Wrangler `--no-bundle`. It does not rebuild the UI or recompile the Worker. Operational
variables and private inputs keep their existing injection paths. Unnamed provider/Gmail secrets remain untouched.

Each image publisher loads and verifies the exact tested archive before pushing it, then records a registry digest.
A Docker image ID is not a pullable registry digest. VPS releases receive the pullable digest. Recall publishes its
already-built ZIP bytes after checking the Chrome/Orion manifests and source identity, unless only the stamped version
differs from the latest release.

Website's separate release workflow reads and validates the current public content snapshot. Its Bazel root requires
that snapshot explicitly; an unconfigured build cannot silently produce an empty production site. No-change checks
skip publication. Artifact verification, live route/identity verification, release records and rollback remain in
that workflow. Its component code SHA follows the source/build closure declared by Bazel.

## Production ordering and recovery

Publishing is restricted to `main`, after the gate, under each application's existing production lock. Model Router
precedes its callers; Todofy precedes Tasks; Tasks precedes Watch; Storage precedes the apps that bind its
`BackupObjects`; Home waits for the Ops/service entrypoints it binds.
Newsletter's independent image and Platform's image finish before their paired VPS release. The Codex gateway can
release independently. Website keeps its own content/publication lock.

The shared [Worker release recipe](../.github/workflows/worker-release.yml) selects source under the lock, compares
actual configuration, preserves owner pauses, runs hostname guards, applies the existing migrations, publishes and
verifies provider identities. With `check_only` it stops after that comparison (Model Router still runs its read-only
owner-connection check), which is what a recipe check runs. Drift repair uses the last verified source and the same
recipe; it can rebuild that fixed source with Bazel without relying on an old Actions artifact still being retained.

Each app's `release-<app>` action writes and removes its own secrets file and runs only the probes that app alone has.
The steps the apps share (workspace install and config read in `worker-prepare`; dry run and bundle budget, hostname
guard, migrations and deploy, version and Access probes in `worker-deploy`) take the app's differences as literal
inputs. Todofy's two Workers and the website relay keep their own recipes, and the three VPS images share
`publish-image`.

Cloudflare access is split by purpose. Worker and website releases, their checks and repairs, and the account
inventory comparison use only the production `CF_DEPLOY_TOKEN` (Workers, D1, R2 read, the zone's Worker routes, zone
and DNS read). The broader `CF_API_TOKEN` stays with infrastructure: Infra apply, the reconcile's infrastructure
comparison and the private release. Mail Hero keeps `MAIL_HERO_CF_API_TOKEN`, and Home's analytics keep their own
read token. A release job never names `CF_API_TOKEN`, even as a fallback, because every secret a job references
reaches its runner. The deploy token's exact permissions are in
[Cloudflare initialization](../tools/cloud-bootstrap/README.md#cloudflare-token-权限).

Explicit VPS resume continues the daemon's held immutable release. It never builds or publishes replacement images.
The existing bootstrap, draining, admission and persistence rules continue to apply.

After merging a branch whose run passed `CI gate` with the same code tree, wait for the resulting `main` SHA's
publication **and** its matching Personal cloud reconcile. A branch check, image build or upload alone does not prove
production is running the revision or that drift is resolved.
The reconcile after CI (or in new mode after a Private lane run that CI or a dispatch started) does not compare
Workers: CI's release jobs verify the Workers it publishes, and every Worker is compared in the daily run, in new mode
also after the lane's own daily run when that run settled or deferred and `main` has not moved on (so it fails on the
Worker drift the daily run found instead of clearing that run's failure), or in a manual `check`. A daily lane run
the reconcile passes over (stopped, superseded or `ci_not_green`), or one after which `main` moved on, compares
nothing and its reconcile still concludes success.

## Local use

With the fixed Bazel version available on `PATH`:

```sh
bazel test //tasks:check
bazel build //tasks
bazel test //proto:check
bazel test //newsletter:check
```

For the affected plan, place fixed Target Determinator on `PATH` as well:

```sh
python3 tools/bazel/ci/plan.py --output /tmp/bazel-plan.json
python3 tools/bazel/ci/run.py --plan /tmp/bazel-plan.json --group node
```

The [dependency guide](dependencies.md) describes upgrades and the authoritative locks. Application runbooks describe
runtime behavior and recovery; they are not additional build/configuration sources.
