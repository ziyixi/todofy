# CI and deployment

[Bazel](bazel.md) owns code generation, builds, tests and release artifacts. [CI and deploy](../.github/workflows/ci.yml)
selects affected targets, checks them and builds their artifacts and images; it releases nothing.
[Deploy](../.github/workflows/deploy.yml) releases every Worker, Home, the website and the VPS services from the desired
state that main's green runs fold into ([Desired and observed state](#desired-and-observed-state)). Actions owns
credentials, production locks, deployment ordering and live verification.

## Workflows at a glance

| Workflow | Runs when | What it does |
| --- | --- | --- |
| [CI and deploy](../.github/workflows/ci.yml) | Every push; manual dispatch with `app` | Selected checks and artifacts; on `main`, the selected VPS images, the bootstrap bundle image and the VPS host intent call, the recipe's check-only preflights and the Recall extension. It releases no Worker, website or VPS service |
| [VPS host](../.github/workflows/vps-host.yml) | Called by CI on `main` after VPS bundle publish | Signs the commit's host converge intent with the job's OIDC token, uploads it for Deploy's host converge job and reads it back with the published bundle's own host agent (`verify`, a notice or warning). A signing failure fails CI; the read-back never does. Nothing reaches a host from it ([Checked artifacts](#checked-artifacts)) |
| [VPS host converge](../.github/workflows/vps-host-converge.yml) | Private administration's `host-arm` after it armed the host; manual (on `main`) | Asks the release daemon for another converge of the host intent it stores, after the private release lock is free; signs and stores nothing and never fails ([Host converge](#host-converge)) |
| [Worker release](../.github/workflows/worker-release.yml) | Called by Deploy, by CI (check-only preflights), by reconcile and by the Private lane | One Worker's locked publication, verification and receipt |
| [Private Bazel](../.github/workflows/private-check.yml), [Private release](../.github/workflows/private-release.yml) | Private Bazel: called by CI and by the Private lane. Private release: called by Deploy (the cluster-only operations before a VPS release), by the Private lane and by Private operations | Check and publish the pinned private source |
| [Personal cloud reconcile](../.github/workflows/personal-cloud-reconcile.yml) | After each Private lane run on `main` (one Deploy started dispatches it itself) and each successful CI dispatch on `main`; daily (GitHub often starts it hours late); manual | Compares infrastructure, the VPS and resource registration, and in daily and manual runs (also after the lane's own daily run) every Worker; repairs only when asked or `PERSONAL_CLOUD_AUTO_REPAIR` is on; for any other infrastructure change, prints the Infra apply `expect`; fails for a failed lane run ([Reconciliation follows the lane](#reconciliation-follows-the-lane)) |
| [Newsletter Content Config](../.github/workflows/content-config.yml) | When a `main` commit changes `newsletter/content-config/`; after each successful CI of a `main` push; when Deploy state records another Newsletter image; manual | Validates the configuration in a released image and publishes the bundle when it changed. The image the server runs has to read it too ([Settings](#settings)). It does not wait for main's CI: branch CI ran `//newsletter:settings_check`. A commit that also changes the engine waits for the new image, so the run after its CI publishes it |
| [Settings](../.github/workflows/settings.yml) | When a `main` commit changes `model-router/settings/` or the `private` pin; when Deploy state records another Router release; hourly; manual | Writes Model Router's monthly budget and Home's ops policy, compiled from the pinned private commit, into the D1 rows the Workers read, when they differ, and reads them back. It does not wait for main's CI and releases nothing: branch CI checked both ([Settings](#settings)) |
| [Infra auto apply](../.github/workflows/infra-auto-apply.yml) | After each Personal cloud reconcile run on `main` that failed | When the comparison found drift the repair did not fix: applies main's newest green commit, unless the plan deletes, replaces, forgets or recreates a vanished object (held for Infra apply); then reconciles again as a check |
| [Infra apply](../.github/workflows/infra-apply.yml) | Manual only | Applies one reviewed infrastructure plan, including what the automatic apply holds |
| [Private operations](../.github/workflows/private-ops.yml) | Manual; monthly `restore-check` on the 3rd | Private infrastructure, k3s, publication and verification operations |
| [Private administration](../.github/workflows/private-admin.yml) | Manual only | The only workflow whose job maps to the cluster's administration user (cluster-admin): `k3s-check`, `k3s-plan`/`k3s-apply` of the chosen administrator directory (the private release scope, such as a new application's namespace, or [Flux](../platform/flux/README.md)'s `platform/flux/controllers` and `platform/flux/releases`), the break-glass `k3s-restart` of one declared workload (Newsletter, the Codex gateway or the KV store), `k3s-enable-kv-store`, which registers the KV store's volume and workload on an existing cluster (idempotent), and `host-arm`, which arms root's host agent from the newest signed bundle on `main` (or repairs a locked one) and then dispatches VPS host converge ([Rebuild](rebuild.md#宿主组件收敛)) |
| [Private lane](../.github/workflows/private-deploy.yml) | After each successful CI of a `main` push; when Deploy finds the private application behind; daily; manual | The only path that releases the private application; redeploys Home when needed ([Private lane](#private-lane)) |
| [Website release](../.github/workflows/website-release.yml) | Deploy's Website deploy, the relay Worker's daily dispatch, Home's 立即同步; manual | Notion snapshot, build, deploy and verification; unchanged content is not redeployed |
| [Dependency audit](../.github/workflows/dependency-audit.yml) | Daily; manual | Scans the root Node, Python and Go locks with the pinned OSV-Scanner; fails on a finding missing from its hashed baseline and prints only a code and a count ([Workspace dependencies](dependencies.md#audit-locked-dependencies)) |
| [Deploy state](../.github/workflows/deploy-state.yml) | After each CI, Deploy, private lane, reconcile, Infra apply and Infra auto apply run on `main`; every six hours; manual | Records what production runs (release receipts, main's CI, reconcile and both Infra apply workflows' results, the Actions variables) on the branch `deploy-state`; fails when a variable differs from `config/github-variables.toml`; starts Newsletter Content Config or Settings when the version that reads their values changed ([Desired and observed state](#desired-and-observed-state)) |
| [Deploy](../.github/workflows/deploy.yml) | After each CI run on `main`; hourly; manual | The release controller: folds `main`'s green CI plans, CI dispatches and the holds of `config/deploy.toml` into the commit each release unit should run, compares it with the receipts, records both on `deploy-state` as `desired.json`, then releases each unit that lags (every Worker, Home, the website, and the VPS services from the image digests it recorded), hands the daemon the host intent CI signed after a platform release and follows root's host converge ([Host converge](#host-converge)), and starts the Private lane when the private application lags, retrying on the next run until it converges ([Desired and observed state](#desired-and-observed-state)); also dispatches each listed workflow whose schedule GitHub skipped (below) |
| [Branch cleanup](../.github/workflows/branch-cleanup.yml) | Weekly; manual | Deletes this repository's branches whose work is finished and lists every other one with its reason; the private repository runs the same script itself ([Branch hygiene](branch-hygiene.md#finished-branches)) |
| [Secrets sync](../.github/workflows/secrets-sync.yml) | Hourly; when `config/github-secrets.toml` or the tool changes on `main`; manual with `mode` | Copies each changed 1Password item into its Actions secret, puts back a secret changed or deleted on GitHub, deletes retired ones; fails on any of those hand changes and on a secret the file does not name ([Secrets from 1Password](#secrets-from-1password)) |

Every workflow of both repositories has an entry in [`config/github-workflows.toml`](../config/github-workflows.toml):
its file, its schedule exactly as the file's cron lines, what breaks for the owner when it stops, and who watches it
(rule WORKFLOW, `.github/scripts/test_github_workflows.py`; the private repository's test checks its own files against
it). A workflow that runs on `main` by itself is read by Home (`watch = "home"`, with `overdue_hours` when it has a
schedule) or by a workflow Home reads that runs after it; Home's bundled copy is generated from the list
([Home design §4.1](../dashboard/docs/design.md#41-github-actions-on-main)). A failed run, a schedule GitHub has not
started for longer than `overdue_hours` and a disabled workflow each become an item of Home's inbox, which the
unattended ops rounds and fix runs pick up; GitHub starts scheduled runs on this repository hours late and sometimes
drops one, so no bound is under a day. A scheduled workflow whose dispatch without inputs does what its schedule does
also has `redispatch_hours`: once its newest run on `main` that a schedule started, or a workflow's job token
dispatched, is older than that, Deploy's job `schedules` (`.github/scripts/redispatch.py`, after every CI run on `main`
and hourly) dispatches it on `main` and logs `REDISPATCH_STARTED`. Home counts that run like a scheduled one, so a
skipped schedule runs within a few hours of its bound instead of waiting for the next one, and `overdue_hours` remains
the alarm when even that does not happen (at least six hours after `redispatch_hours`).

| I want to | Use |
| --- | --- |
| Release normally | Push to `main`; nothing to press |
| Republish one application | CI and deploy, `app=<name>` (`all` for every release, `both` for Todofy and Mail Hero): CI checks and builds it (its images too); Deploy, after that run, releases what it built again |
| Release every Worker with a shared release recipe change | Push to `main` with `Release-All: true` (exactly; lowercase `true`) in the trailer block of the commit that lands there, the squash message for a squash merge; required when the change alters what other Workers deploy ([What runs](#what-runs)) |
| See what production runs now | The branch `deploy-state` (`releases.json`, `checks.json`, `variables.json`; `desired.json` and `rollout.json` for what Deploy releases toward); its history is the history of what ran |
| See what production should run, and what lags | `desired.json` on `deploy-state`: each release unit's desired commit and `converged`, `due`, `held`, `unknown` or `untracked` |
| Keep a release unit where it runs | A `[[hold]]` in `config/deploy.toml` (any unit but Home, `until` at most 30 days ahead, `why`); remove it once it expires. Rolling back (`source`) is refused while the controller is on |
| Pause every Deploy release | `controller = "shadow"` in `config/deploy.toml`: Deploy only records |
| Change, add or remove an Actions secret | Change its 1Password item (`python3 tools/github-secrets/put.py set <NAME>`), never GitHub; add or retire the name in `config/github-secrets.toml` ([Secrets from 1Password](#secrets-from-1password)) |
| Add, remove or reschedule a workflow | Edit its entry in `config/github-workflows.toml` in the same change, then `python3 .github/scripts/github_workflows.py` to regenerate Home's copy |
| Change an Actions variable (a switch) | Change it on GitHub and in `config/github-variables.toml` together; Deploy state fails until both agree |
| Merge a green branch after `main` moved | `python3 tools/bazel/ci/merge_ready.py <head>`: merge now, or take `main` in once first ([Merging a green branch](#merging-a-green-branch)) |
| Merge a private PR | `python3 tools/bazel/ci/merge_ready.py --private-pr <n> --pin-pr <m> --merge`: it merges only what it judged `PRIVATE_MERGE_READY` ([Public half first](#public-half-first)) |
| Turn off main's tree reuse | repository variable `CI_REUSE_MODE=sha` (main then reuses only an exact-SHA green branch run; delete the variable to turn tree reuse back on, [Checked artifacts](#checked-artifacts)) |
| Resume a held VPS release that Deploy started | Nothing: the daemon continues it by itself after the retry time in `platform/intent.toml` and restarts leftover Newsletter work (platform deployment README "Convergence") |
| Clear a held VPS release when the daemon itself cannot (break-glass) | Private administration `k3s-restart`, first `workload=codex-gateway` when the activity's model context is still open, then `workload=newsletter` (each waits for its new Pod); the daemon then continues the held release |
| Resume a held VPS repair that reconcile started | Personal cloud reconcile, `operation=resume` and its `resume_release` |
| Check or repair cloud drift | Personal cloud reconcile, `check` or `repair` (Fleet links it) |
| Converge the VPS host again to the intent the daemon stores | VPS host converge, dispatched on `main` ([Host converge](#host-converge)) |
| See the infrastructure plan | Personal cloud reconcile, `check`: its Infrastructure summary has the address table, the reason for each address it does not repair, and the Infra apply `expect` |
| Apply an infrastructure change | Push it to `main`: once its CI passes and the reconcile finds the drift, Infra auto apply applies it |
| Apply a held infrastructure change (delete, replace, forget, a vanished object) | Infra apply: `expect` from the Infrastructure summary of Personal cloud reconcile (it also prints the `gh workflow run` command with `expect` alone, to run only while `main` is still the summary's `Source`); `confirm_destructive` only for a reviewed delete, replace or forget; then reconcile `check` |
| Complete a Worker receipt | Personal cloud reconcile, `record` with `record_app` and `record_deployment_id` |
| Operate the private application | Private operations, choose `operation` |
| Change cluster-wide k3s access (the release scope, a new application's namespace) | Edit the private release scope's directory, pin it, then Private administration `k3s-plan` and `k3s-apply` |
| Install or change Flux, or add a service it releases | Edit [platform/flux](../platform/flux/README.md), then Private administration `k3s-plan` and `k3s-apply` with `manifests` naming the directory |
| Rehearse the private lane on a branch | Private lane dispatched on that branch, optionally with `force_home`; nothing releases or deploys |
| Repeat a private lane run | Dispatch Private lane on `main`, or `Re-run all jobs`; never `Re-run failed jobs`. A run that deferred its release (`busy`) is replayed by the next Deploy run (hourly), which starts the lane while the private application runs an older commit than main's newest green one, or by the lane's daily run (15:23 UTC) |
| Update the website from Notion now | Home's 立即同步 |
| Recover or rebuild the website | Website release, `recovery` or `bootstrap` |
| Change Newsletter content, models or efforts | Edit `newsletter/content-config/` (the models are `models.yaml`) and merge it to `main`: Newsletter Content Config publishes it at once, the service reads it within 15 minutes, and the next run uses it. Nothing is released |
| Change the monthly model budget | Edit `model-router/settings/budget.json` and merge it to `main`: Settings writes it at once and the Router reads it within 30 seconds. Nothing is released |
| Send the daily Newsletter | Nothing in Actions: the k3s `newsletter-daily` CronJob runs at 06:00 America/Los_Angeles |
| Know a delivery is done | CI for the `main` SHA is green (`CI gate`; its release jobs verify each Worker they publish), the Deploy run after it released every unit it named (`DEPLOY_RELEASE`; `desired.json` shows no `due`), then the Private lane run at that SHA succeeded with `Private lane settled`, then the Personal cloud reconcile that lane run started (same SHA, not skipped because `main` moved on, and no comparison summary saying a newer main revision arrived while it waited for its lock) passed, including Require resolved infrastructure drift and Require the private lane result; after a CI dispatch, the reconcile after that CI run |

Beyond the reconcile's routine repair, Infra auto apply and Infra apply are the only writes of `infra/` resources; see
the [infra README](../infra/README.md#apply-p4).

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
browser (two shards), workerd (four shards; both balanced by recorded duration), CPU, container and generic checks. It does not run an
entire app because one test file changed.
A branch push whose recent branch commit (one of its last four first-parent commits not on `main`) already has a
green branch run plans incrementally: it runs only the leaves also affected since that commit, which its run checked
green. Releases, recipes and `main_always` leaves stay whole, so main's tree reuse below reads the same plan shape.
Merging `main` into a branch (or fixing one test) then reruns only what the merge (or the fix) touched, so the branch
catches up with a moving `main` quickly. The baseline step logs `INCREMENTAL ancestor=<sha> run=<id>` or
`INCREMENTAL none reason=<code>`; a failed comparison logs `INCREMENTAL_FALLBACK` and runs every affected leaf.
Private Bazel plans the same way from the branch's nearest commit whose run passed its private tests, even when that run
is red because the pinned private commit was not on the private `main` yet (`PRIVATE_INCREMENTAL ancestor=<sha>`).
On `main` it drops the leaves that a merged pull request's run already passed on the same inputs, as the `merged` scope
below does for the public ones (`PRIVATE_MERGED_HEADS commits=<n> heads=<n>`).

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
secret helpers. No Worker release depends on it; each names it with a `recipe-user:worker` tag. When a `main`
push changes it, only its canary, Newsletter console (`recipe-canary:worker`), is selected to release for it. Every
other user that is not releasing for its own change runs the recipe's read-only `check_only` preflight in
`Recipe check (<app>)` after the gate. A commit in the cumulative range whose trailer block holds exactly
`Release-All: true` selects all 14 Workers instead and runs no check. A dispatch selects what it names and ignores
both. Deploy releases what a run selected only once the run succeeded.

A failed or cancelled check fails the run, so Deploy folds nothing from it, the canary included, and the next `main`
push still has the recipe change in its cumulative diff and repeats the checks. The gate does not need the check. The
private release runs only in the [Private lane](#private-lane), which follows a successful CI run, so a failed check
holds it until a later run on `main` succeeds.

The check is narrow. It proves that each user's `prepare` and `preflight` still pass under the changed recipe and that
no user needs a manual change, and it passes when a user's committed configuration differs from live in a way a release
would update. For Model Router it also runs the read-only owner-connection check every Model Router release runs, and a
missing connection fails it. It runs none of the shared deploy and secret helpers, the prepare and deploy actions'
steps, cf-guard, the release probes or `assets-session-retry.sh`. So a recipe change needs `Release-All: true` when it
changes what the other Workers deploy (a var or secret the shared helpers produce, a deploy flag), or when it touches
code or a branch the canary does not run. The canary injects only `BUILD_SHA`, names its owner, uses only the `strict`
guard, deploys static assets and declares no D1 or Durable Object migrations, so it leaves out, among others: D1
migrations before the deploy (Links, Mail Hero, Model Router, Tasks), a deploy without static assets (Personal MCP,
Storage), `production: 'false'` and the private catalog step (Home), no bundle-size check or no Access paths (Personal MCP),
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

The Changes job also holds the platform namespace's [workload admission policy](../platform/k3s/admission/README.md)
to the workloads of the commit it compares with: `bazel run //platform/checks:admission_history -- "$BASE"` renders
that commit's `platform/k3s` and fails when this commit's policy refuses one of its workloads, so a relaxation lands
with or before the change that needs it and a tightening only after the use is gone from `main` (meanwhile the
allowance waits in `RETIRING`, the policy README's two steps). A branch that changes
neither `platform/k3s` nor `platform/checks` skips it. `main` runs it on every push except one that reuses a green
branch run in full, whose branch compared the same tree with the same base ([checked artifacts](#checked-artifacts)).
On `main` an empty base (a manual dispatch) means `HEAD~1`. Only a branch whose checkout has no merge base skips for want
of history. A base older than the policy is skipped, saying so.

A branch compares with its merge base against `origin/main`. A `main` push compares with the newest successful main
workflow ancestor, so a failed publication remains in the next cumulative release diff. A manual dispatch checks the requested applications plus shared contract/tool/infrastructure roots, then selects
the requested publications. `all` checks the full graph. `both` means Todofy and Mail Hero; `all` means all declared
releases. Newsletter and Platform keep their paired image publication and VPS rollout.

Tests use Bazel's cache, which only `main` pushes save. CPU checks always execute when selected. Container probes,
provider verification and live publication checks execute each time; cached unit tests do not substitute for them.
Browser archives, Python/Node interpreters, generators, dependency resolutions and OCI bases are pinned.
Ubuntu/Docker integration setup remains an explicit CI environment requirement.

### Settings

Values an application reads at run time are data, kept apart from its code: one directory a group, one Bazel target
(`:settings_check`) that names every test reading those values, Lean proofs included, and one workflow that publishes
the group right after the merge, without waiting for main's CI or a Deploy. The code keeps the limits no setting may
pass, and the service keeps its last good values when a published one is refused.

| Settings | Check | Published by |
| --- | --- | --- |
| `model-router/settings/` | `//model-router:settings_check` | [Settings](../.github/workflows/settings.yml), into the Router's D1 |
| `newsletter/content-config/` | `//newsletter:settings_check` | [Newsletter Content Config](../newsletter/docs/content-config.md) |
| The private ops policy, rules and prompts | The private check of the pull request that pins them | [Settings](../.github/workflows/settings.yml), into [Home's D1](../dashboard/docs/design.md#13-ops-policy) |

A branch push that changes only files in these directories takes the settings lane
([`settings_lane.py`](../tools/bazel/ci/settings_lane.py)): Changes runs the changed groups' targets as its last step,
plans nothing, and `CI gate` asks for no other job. A BUILD file, a link, an executable or any file elsewhere, a
handoff file included, means the usual plan, so such a branch keeps its record in the pull request instead. The lane
uploads no `bazel-plan-<tree>`, so main never takes its run for a full one: main's own run after the merge checks
everything the values reach. To add a group, add its directory and target to `LANES`, and both with its workflow to
this table; the full plan runs the same target through the application's `check`.

A new format waits for its release. Each workflow first has the version that production runs, which `deploy-state`
names, read the value; one it cannot read is published once the release that can is live: Deploy state records it and
starts the workflow again. A changed reader must still accept the value in force, which stays until then. Home needs no
such check: a policy it refuses leaves its last release's in force.

## Private checks

The reusable [Private Bazel](../.github/workflows/private-check.yml) workflow runs alongside public checks and is
required by `CI gate` for builds with private access. It checks out the exact `private/` gitlink recorded by the
parent revision, then builds `@private//:private` and tests `@private//:check` from the parent repository. Push the
private commit before updating the parent gitlink, and land it on the private repository's `main` before the parent
change merges. The private release, the private catalogue step and a `main` run of these checks (whose caches
production restores) check out a private commit only when it is already on that `main` and otherwise stop with
`PRIVATE_CHECKOUT_NOT_ON_MAIN`. A branch push builds and tests any pushed commit, and its `pin` job fails with the
same code until the commit is on the private `main`, so `CI gate` stays red before the merge rather than after it.
Land the private change once every other job is green, `Private order` included ([public half
first](#public-half-first)): `merge_ready.py --private-pr` checks that and merges. Then re-run the failed jobs; on a `main` run that already failed this way, land it or
merge a re-pin to a later commit on the private `main`. Fork builds without private access skip this job; public checks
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
semantics, pins the matching private change in the same pull request: that is a full private release. The step names
the private commit that added the check (`GUARD_SINCE`); a pinned revision that carries the check without that commit
in its history fails (`GUARDED_PATHS_GUARD_SINCE_STALE`), since the commit was rewritten or squash-merged, so the pull
request that pins such a revision updates `GUARD_SINCE` too.

On branch pushes the plan job also runs the private fix-run gate (`ops/fix_gate.py`) of the private revision the
merge base pins, main's, never the branch's own pin. It applies to a
branch named `claude/ops-fix-*` or one whose commits since the merge base carry an `Ops-Fix-Item:` trailer, the
unattended fix runs of Home's incident inbox ([Home design §11](../dashboard/docs/design.md#11-incident-inbox)): the
change, the private files between the two pins included, must touch no guarded path of the base's policy
and stay within a file and line bound. The log shows only `OPS_FIX_GATE_OK`, `OPS_FIX_GATE_SKIPPED` or a fixed code
with counts (`OPS_FIX_GATE_GUARDED`, `OPS_FIX_GATE_TOO_LARGE`, `OPS_FIX_GATE_FAILED`); a fix run's branch whose base
pin has no gate, or that has no merge base, fails (`OPS_FIX_GATE_UNAVAILABLE`).

On branch pushes the plan job also keeps the private applications' features out of public names
(`tools/bazel/ci/public_names.py`, rule PUBLIC-NAMES). It judges the branch's name and the titles of its open pull
requests against words that only the pinned private revision lists: an application's name always fails, a feature word
only when the branch moves the `private` gitlink. Renovate's branches pass. The log shows `PUBLIC_NAMES_OK`, or
`PUBLIC_NAMES_PRIVATE_WORD` with where it was found, never the word; `PUBLIC_NAMES_FAILED` means that the list or the
gitlink could not be read. Give the pull request a generic title, or push the work under a generic branch name and
delete the old branch, since a branch cannot be renamed in place. Before the first push of a branch that will move the
pin, run this from a checkout with `private/`, once the pin is committed:

```sh
python3 tools/bazel/ci/public_names.py branch --branch <name> --base "$(git merge-base HEAD origin/main)" --show
```

A squash commit's title repeats the pull request's. The weekly [rules audit](rules-audit.md) reads the titles that
landed on `main` and adds the words the list lacked.

On branch pushes the plan job also checks the pinned private ops policy's signal inventory against this tree
(`ops/check_inventory.py`): every code that an `ops_v1` entry of an `app.toml` declares in `app_only_signals` must be
in it, or Home would open an item for that code with no rule to handle it. The log shows only `OPS_INVENTORY_OK` or a
fixed code (`OPS_INVENTORY_MISSING` with a count, `OPS_INVENTORY_CHECK_FAILED`), and a revision without the check is
skipped. So a pull request that declares a new status code pins a private commit that lists it, with its rule, in the
same pull request; run the script with `--list` against your checkout to see which codes are missing.

The private check job restores the shared repository cache and a public Bazel action cache read-only (under main's
save path, which is part of an entry's version, then moved to an ephemeral directory) and never saves, so unchanged
public dependencies hit the disk cache and private outputs never reach the public Actions cache. Planning runs once in the
`plan` job and hands its selection to the test shards so shards skip repeated Target Determinator work. The shards
receive the positions of the selected tests in the private test list, not their names: the plan job runs the planner's
own query (`bazel query 'tests(@private//:check)'`) and uploads only an index of those positions with the list's size
and digest (`tools/bazel/ci/private_target_index.py`, artifact `private-target-index-<sha>`, kept 1 day;
`-order` follows the SHA in the order run). The list's
order and digest are keyed (HMAC-SHA256) with the pinned private checkout's tree id, which only the index script sees,
so the positions mean nothing without a private checkout. Each shard runs the same query, refuses a list with another
digest and takes its share of the selection in the planner's order, the same round robin as before. The query's output
stays in a runner file that the step keeps for the sealed failure output (below) only when the query fails
(`PRIVATE_TARGET_QUERY_FAILED`), and the query stops at the test steps' deadline. A shard re-run downloads that index, so after a day re-run all jobs of the run (the
plan job uploads a new index), not only the failed shard.

Private Bazel output never reaches the public log. Bazel names private targets even when everything passes, so the
build and the tests write their output to a runner file that the step deletes: a passing step prints none of it, a
failing one keeps all of it, failing tests' logs included (`--test_output=errors`), and keeps its exit status. The plan
step treats its planner's output the same way: the log shows fixed codes only, and a failure ends with
`PRIVATE_PLAN_FAILED`, after the planner's own `PRIVATE_PLAN_<CODE>` when it refused its input. A failing job's
last steps seal what its steps kept (`tools/bazel/ci/private_failure_logs.py`) and upload only the ciphertext as the
artifact `private-failure-logs-<job>-<index>-<attempt>` (`<job>-order` in the order run), kept 3 days. Its keys are derived from the pinned private
checkout's tree id, like the shard index's, and each file carries a MAC. Open it on your own machine from a private
checkout that holds the pinned commit (the helper refuses to run in Actions; see the private repository's
`ci/README.md`). The target list, progress lines, result paths and per-test summary are also switched off. Each shard
prints its target count and a digest of its list (`PRIVATE_SHARD <i>/<n> targets=<count> list_sha256=<12 hex>`). A
failing private test is retried up to twice (`--flaky_test_attempts=3`). Retries can make a hanging test outlast the
job's 35-minute limit, whose cancellation would keep none of the captured output, so Bazel and then the drill stop at a
deadline 31 minutes after the job starts, as recorded by the job's first step (an interrupt, then a kill a minute
later). The step then keeps the captured output and, because Bazel prints a test's logs only once all its attempts end,
the logs of the test attempts that failed during the step (`test_attempts/attempt_<N>.log`), then
`PRIVATE_DEADLINE_REACHED` and the summary, and fails; every test the interrupt stopped is listed as
`PRIVATE_TEST_NO_STATUS <hash> attempts=<n>`. A command killed before the deadline keeps its captured output and prints
`PRIVATE_COMMAND_KILLED`, no attempt logs. A test step that passes keeps the failed attempts' logs of every test
that passed only on a retry (`attempts.log`, `::notice::PRIVATE_RETRIED_ATTEMPT_LOGS_KEPT`), and the job seals and
uploads them as a failing job does, so a flaky private test's first failure can be read. From Bazel's build event
file, `tools/bazel/ci/private_test_summary.py` prints `PRIVATE_TEST_COUNTS targets= passed= flaky= failed= timeout=
other= retried=` and one `PRIVATE_TEST_<STATUS> <hash> attempts=<n>` line for every test that did not pass or ran more
than once, in the log and in the job summary's "Private tests" section; then, in the log, the ten slowest tests
(`PRIVATE_TEST_SLOW`) and every test whose slowest attempt used 90% of its Bazel timeout (`PRIVATE_TEST_NEAR_TIMEOUT
<hash> 92% 276/300 s`), which is to be made faster or sharded before it fails. A hash is the first 10 hex digits of an
HMAC of the label written `private//<package>:<name>`, keyed with a salt file of the private repository; map hashes on
your own machine with the same file (the helper refuses to run in Actions, and without `--salt-file` prints plain
SHA-256 hashes, which match no log since 2026-12-20):

```sh
bazel query 'tests(@private//:check)' | python3 tools/bazel/ci/private_test_summary.py --map \
  --salt-file private/ci/obfuscation_salt.hex
```

Production secrets, credentials and private deployment outputs remain protected.
Scheduled Personal cloud reconcile runs (and the one after each settled or deferred Private lane run) compare the live
private sources with the pinned gitlink (or its newest settled release).

Before each platform VPS release, Deploy's observer access job first checks and applies the canonical read-only
discovery grants through native Actions, from the release's own commit and its private pin; then the data-plane tunnel secret sync writes the tunnel's token. Both run
through Private release, one after the other, so that while a release holds the `private-production` lock neither
replaces the other as its one pending entry. The VPS rollout waits for both and for the Fleet consumer, so a new
observer does not arrive before its receiver or access is ready. A refused access plan preserves the running version.

The private application is released only in the [Private lane](#private-lane), after CI. CI checks the pinned private
source (Private Bazel) and releases nothing; Deploy grants the observer access a VPS release needs, but releases nothing
private itself, not even after a dispatch of `all`; Private operations `release` publishes the private application again on demand.
Branch checks never deploy.

Private release takes `source` (default empty: the caller's commit) and `require_forward` (default false). `source` is
the public commit it releases from, which may be older than the caller's commit: the job checks out the caller's
commit, then the source's tree for the private checkout and the entry point, whose checked source (`GITHUB_SHA` to the
private entry point) is the source. When `require_forward` is true, a step inside the `private-production` lock and
before the source's checkout or any private action runs `.github/scripts/private_source.py forward`: the source must
still be on `main` (`PRIVATE_SOURCE_NOT_ON_MAIN`) and be the newest released parent or descend from it
(`PRIVATE_SOURCE_SUPERSEDED`); it prints `PRIVATE_SOURCE_FORWARD`. The Private lane's release passes its source and
true; Private operations passes the newest green commit and requires the check for the two operations that write a
private release record (`release` and `finish-worker`); Deploy's two callers (Observer workload access and Data-plane tunnel secret sync) pass the platform release's source
and no forward check. So a release that waited for the lock, or a re-run of an old run, never
puts an older pin back.

Private operations and Private administration run on the newest commit on `main`'s history, up to the dispatched one,
whose own newest completed CI run on `main` (push or dispatch, among the 50 newest runs) succeeded, with that
commit's gitlink (`private_lane.py source`, which prints `PRIVATE_LANE_SOURCE source=<sha> revision=<sha>` and fails
with `PRIVATE_LANE_NOT_GREEN` when there is none). A dispatch while `main` moves faster than CI therefore still finds a
green source instead of failing the private entry point's own CI check.

Actions prints each step's env, `with` and `run` text in the public log and masks only secrets, so every value the
private release reads (its deploy settings `PRIVATE_DEPLOY_VARS` and the cluster CA `K3S_CLUSTER_CA` among them) is a
`production` secret, never a repository variable; a test keeps every variable a workflow reads on a reviewed list of
public switches. `release`, `finish-worker` and the migration cutover and rollback refuse to start without either
setting (`PRIVATE_DEPLOY_VARS_MISSING`, `K3S_CLUSTER_CA_MISSING`); deploy settings meant to be empty are `{}`.
The jobs that reach the Kubernetes API (the four private release callers and Private administration) also pass the
API transport's own Access token, `K3S_ACCESS_CLIENT_ID` and `K3S_ACCESS_CLIENT_SECRET` (optional: while both are empty
the transport presents `PLATFORM_ACCESS_*`); the VPS deploy and the reconcile, which reach only the runtime API, do not.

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
`PATCH_PERMISSION`); nothing appears until the pinned private revision reports them. Private administration's
`host-arm` reports root's arm answer as `PRIVATE_DIAGNOSTIC=HOST_ARM,CODE,<CODE>` (`ARMED`, `REARMED` or one of the
`ARM_*` refusals, the closed `arm` codes of [host-converge-v1](../contracts/host-converge-v1/README.md)) and its mode as
`PRIVATE_DIAGNOSTIC=HOST_ARM,MODE,FIRST` or `REPAIR`. A private batch job's failure
code shows as the step `JOB_<CODE>`: every code of the shared job kit (`packages/py-jobkit` `FAILURE_CODES`) is
accepted as the kit defines it, and a private job's own code only once it is listed in the script's
`PRIVATE_JOB_CODES`.

A failed private release operation keeps that runner file for diagnosis the way a failing Private Bazel job keeps its
output: before the step deletes it, `private_failure_logs.py keep`, in the step that holds the operation's secrets,
writes its last 4 MiB without them (the values of the runner's mask commands and of every secret variable, whole, by
line, as JSON string values and as `name = "value"` settings, become `***`; the workflow test checks that each secret
of the step has a name the tool treats as secret). The job's last steps seal it under the same key and upload only the
ciphertext as the artifact `private-failure-logs-<operation>-<attempt>`, kept 3 days; the private repository's
`ci/failure_logs.py` opens it. A run that times out or is cancelled keeps nothing. The same holds for every caller of
the private release (the Private lane, Private operations and Deploy's cluster-only steps) and for Private
administration, whose job does the same in its own steps.

Home's release and resource reconciliation generate their private catalogue (Home also its compiled ops policy) from
the newest released private source on the selected source's history: the private commit of the newest successful
private deployment record that a workflow wrote for that source or one of its ancestors, whose gitlink pins that
commit (`.github/scripts/private_source.py`; no such record, or one that is malformed or pins another commit, fails
with a fixed `PRIVATE_SOURCE_*` code). Home's receipt records the commit as `private_sha`, and a repair restores its
receipt's own private inputs (the selected source's exact gitlink for a receipt from before that field). The pull
request gate of the private check still checks the pinned gitlink's compiled policy.
The catalogue's parent-side generator (`.github/scripts/private_catalog.py` and the service-catalog modules it imports)
is the one the `private-catalog` action's `generator-root` names: Home's release runs the selected source's
(`.release-source`, from which Home's archive and its catalogue parser were built), never the triggering commit's,
whose newer fields an older Home would refuse with `PRIVATE_CATALOG_INVALID`; reconciliation's checkout is its source,
and the private lane's Home comparison runs its source's generator, the one its `Dashboard deploy` runs, for both
private commits.
The temporary file stays on the runner, is validated by Home's parser and is deleted afterwards. No catalogue
Secret update or second Home dispatch is required. Private source, configuration and build output remain outside
public artifacts and logs; the public logs name no private target, not even when a private check step fails (see
above). Successful publication records its verified identity through GitHub Deployments.
The main-only `Private operations` workflow remains available for recovery and explicit operating commands. Its one
schedule (19:41 UTC on the 3rd of each month) runs only `restore-check`, the scratch off-site restore whose marker the
private application's `/healthz/backup` probe reads (stale after 35 days); like a dispatch it counts as busy for the
Private lane.
Private infrastructure has its own reviewed plan/apply path; public resources keep their existing publication and
reconciliation owners.

### Public half first

A branch that moves the `private` gitlink and changes public files carries two halves, and the private half merges
first, into the private `main` (the branch's pin job waits for that). From then on every other branch that pins the
private `main` checks it with that branch's own public files, which lack this branch's public half until the parent
change merges. When the private half needs the public one, every other pin fails meanwhile: on 2026-12-15 an ops
policy merged an hour ahead of the Home parser it needed (`OPS_POLICY_INVALID`), and later a locked environment ahead
of the dependency group it read. So a private change merges only once it passes with the parent `main`'s public
files. The public half it needs merges first, in its own parent PR that does not move the gitlink and that works with
the private `main` as it is; then the private PR and the pin.

CI holds pins to that order with the `Private order` run. `Prepare private verification` decides it
(`tools/bazel/ci/private_order.py required`, which prints `PRIVATE_ORDER required=<bool> reason=<code>`): a branch
push whose merge base pins a private revision that the branch moves, and that changes a public file outside
`handoff/` and `docs/history/handoff/`. The run calls this same workflow with `order: true`. Each of its jobs, right
after its checkouts, commits the merge base's tree with the branch's gitlink and checks that commit out
(`private_order.py tree`, which prints `PRIVATE_ORDER_TREE base=<sha> head=<sha>`), so every later step reads the
base's public files, the scripts and actions it runs included: the guarded-path, deny-list, inventory, bindings and
platform checks, the ops policy gate (with the base's Home and catalogue script) and the planner. The planner
(`plan.py --changed-from <the branch's commit>`) keeps only the tests whose inputs differ both from the base's (the
private change) and from the branch's commit's (its public half): any other test has the inputs that the branch's own
run or `main` already tested. When the public half decides no private test differently, the run plans nothing and
ends with the plan job's checks. It skips the fix-run gate and the on-main pin job, which judge the branch's
own change, and its artifacts carry an `-order` suffix. `CI gate` requires it whenever the preparation
did.

Merge every private PR with
`python3 tools/bazel/ci/merge_ready.py --private-pr <private PR> --pin-pr <the parent PR that pins it> --merge`
(`tools/bazel/ci/private_merge.py`, through `gh api`; without `--merge` it only answers). It checks that the pin PR
pins the private PR's head and that the newest `CI and deploy` run of the pin's head finished with every job green or
skipped, `Private order` included, apart from the pin job and the two jobs that gather it (the private check's last
job and `CI gate`). On `PRIVATE_MERGE_READY` the same call merges exactly the head it judged and prints
`PRIVATE_MERGED ... commit=<sha>`, the commit to pin next; a commit pushed meanwhile gives
`PRIVATE_MERGE_REFUSED reason=HEAD_MOVED` and nothing merges. It makes a merge commit; `--merge squash` squashes, and
`--message-file` gives the commit's title and body when a trailer must survive. `PRIVATE_MERGE_WAIT` (no run yet, or
still running) and `PRIVATE_MERGE_REFUSED` (a closed PR, a pin of another commit, a cancelled run, a run in which no
private check passed, or failing jobs, listed one per line; `reason=PRIVATE_ORDER_FAILED` when the order run is among
them) exit 1. Never merge a private PR another way: a commit pushed after a separate `READY` answer would reach the private `main` without any run, and the
private repository has no checks of its own to stop it. The weekly [CI health](ci-health.md) run checks the week's
private merges against this rule after the fact (`tools/bazel/ci/private_merge_audit.py`).

Archive the private handoff note with the change when the work is done before the pin. When it is not, push the
archive afterwards and merge without a new pin: the pinned commit's run also speaks for a later head of the same PR
whose tree differs from it only in Markdown files directly in `handoff/` or `docs/history/handoff/`
(`tools/bazel/ci/private_handoff.py`, which compares the two whole trees). The private checks that read those files,
the handoff check and rule DOCS' links and fences, then run on the new head inside the same call;
`reason=HANDOFF_CHECK_FAILED` lists what they report. Any other difference, a merge of the private `main` included, is
`reason=PIN_MISMATCH` with the paths: move the gitlink to the new head and wait for its CI. The pin of the merge commit
checks the archived files once more before the parent merges.

A red `Private order` means the private change needs the public half: do not merge the private PR. Move the public
files it needs into their own parent PR without the gitlink, merge that, then merge `main` into the pin's branch and
wait for its CI (the base is the branch's merge base with `main`, so the run then checks against the newest public
files). A branch that changes the private check's own scripts together with the steps that run them can fail the
order run, whose steps run the base's scripts; land such a change before the pin too. The reverse order, a public
change that stops taking something the private `main` still uses, is the branch's own run's job: it checks the pinned
revision with the branch's public files.

## Private lane

[Private lane](../.github/workflows/private-deploy.yml) is the only path that releases the private application, after
CI. CI leaves the private release to it, and Home's redeploy too when the pinned private source is not released yet.
The repository variable `PRIVATE_LANE`, which once chose between this lane and a release inside CI, is read by nothing;
the owner deletes it once this path has merged. To see what a run did:

- The lane follows CI push runs only (a dispatch's completion does not say which application it deployed), so a CI
  dispatch of `all` releases nothing private and defers nothing; Deploy, after it, releases Home once Home's pinned
  private source is released. A pinned source that is not released yet goes out with the next push, the next Deploy
  run (which starts the lane while it is behind), the daily run or a lane dispatch on `main`; to publish the private
  application again, use Private operations `release`.
- On a `main` push Changes prints `PRIVATE_LANE_PENDING pending=<b>`: whether the pinned private source is not
  released yet (a failure to read the released source counts as pending). When nothing is pending, Home's own changes
  deploy in Deploy's `Dashboard deploy` (Deploy asks the same question for the commit it releases). When something is, `Defer Home to the private lane` runs instead and the
  lane redeploys Home after the private release, so Home's registration and compiled ops policy change together with
  the private release.
- `select` prints `PRIVATE_LANE_SELECT proceed=<b> reason=<reason> source=<sha> revision=<sha> shadow_base=<sha>`;
  `source` is the public commit the run releases and Home deploys from, `revision` its gitlink, and `shadow_base` the
  plan's base, the released parent (the name is older than the single path). A proceeding run also has a job named
  `Private lane source <sha>`, so a later reader (the private revision check) knows which source the run worked on.
  When `main`'s head pins another private commit than `source` (a newer pin whose CI on `main` has not succeeded yet),
  `select` and `source` add a notice `PRIVATE_LANE_QUEUED revision=<sha> commit=<sha> source=<sha>`: that pin waits
  behind this run, and the lane run after its own CI releases it.

The lane starts when a `CI and deploy` push run on `main` succeeds (any other completion, including a pull request's
or a fork's, skips every job), when Deploy starts it, daily at 07:23 PST / 08:23 PDT, and on a manual dispatch.
Deploy holds the private application in the same desired state as every other unit: it should run `main`'s newest
green commit and runs the one the lane last settled (`desired.json` unit `private`). While it is behind, each Deploy
run (after every CI run on `main`, and hourly) starts the lane unless a lane run is queued or running, so a deferred
or failed release is picked up within the hour; a failed lane run waits out the same backoff as a failed Worker release
([Desired state](../tools/deploy-state/README.md#desired-state)). It runs even when `main` has
moved on since that CI run started: threads merge every few minutes while CI takes 15 to 25, so `main`'s head is rarely
the commit whose CI just went green, and a lane that needed it to be skipped every run for hours. Runs on a ref share
one concurrency group: a running one is never cancelled, and a newer one replaces a pending one, which it covers
because it picks its source and reads what is released when it runs.

Its `select` job (`.github/scripts/private_lane.py`) picks the run's **source**: the newest commit on the run's
history whose own newest completed CI run on `main` (push or dispatch, among the 50 newest runs) succeeded.
A CI run still in flight never stops the run. Without such a commit it stops with `ci_not_green`, when the source is
older than the newest released parent (read on `main`'s history) with `superseded`, so gitlinks only move forward, and
when the triggering CI run is running again (a re-run) with `ci_busy`.
Otherwise it reads the source's private gitlink, the newest released private source, Home's receipts and whether Home
is owed a deferred deploy up to the source. `plan` has Private Bazel compare the release inputs on the source's tree
(verified with `release: true`, so no private tests are selected or run; skipped when the base is the source itself), and `home` generates Home's private catalogue and
compiled ops policy from the lane's private commit and from the one Home ran before, compares their SHA-256 digests on
the runner and removes the files; `home-artifact` builds Home's archive from the source when Home is to be redeployed. Every input and failed
GitHub read fails with a fixed `PRIVATE_LANE_*` or `PRIVATE_SOURCE_*` code, and the log shows only these codes,
booleans and SHAs.

### Admit, release and Home

`plan` starts from the released parent (the public commit of the newest released private source). `admit` then
decides whether this run may release now and prints `PRIVATE_LANE_ADMIT go=<b> reason=<reason>
release_required=<b> attempt=<n>`:

- `superseded`: the source is no longer on `main`'s history.
- `ci_not_green`: the newest completed CI run at the source did not succeed.
- `busy`: a release is needed while something holds or waits for the private release lock: a Private operations run
  is queued, waiting, pending, requested or in progress, or a Deploy run in flight on `main` has reached its `Observer
  workload access` or `Data-plane tunnel secret sync` job (listed and not completed; `private_lane.LOCK_JOBS`). A
  Deploy run that has not reached those jobs does not hold the lane back. A host converge in flight on `main` defers it
  too: Deploy's `VPS host converge` job (listed and not completed) or a run of the converge-only dispatch
  (`vps-host-converge.yml`), read from the plain run listing ([Host converge and the private
  lock](#host-converge-and-the-private-lock)). It is `admit`'s only deferral.
- `ready`: go. A run whose plan selected no release is not held by a busy lock, so Home's redeploy is not either.

On `ready`, the lane's `Private deploy` runs Private release with the source and its gitlink and CI's permissions and
secrets, only on `main`, only when the plan selected a release (or a deferred one is owed, below) and only in the
attempt `admit` decided in. Once it
holds the private release lock it first requires the source to still be on `main` and forward of the newest release
(`require_forward`, see [Private checks](#private-checks)); a release refused there fails `Private lane settled`, and
the next lane run releases from its own newest green source. A verified release then records what each private
application runs on the private repository's own `deploy-state` branch (its last step, `Record the release on the
private ledger`, which holds that repository's optional write deploy key `TODOFY_PRIVATE_LEDGER_KEY`, as the release
step does for the in-cluster agent's documents below;
`PRIVATE_LEDGER_PUBLISHED <commit>`, `PRIVATE_LEDGER_UNCHANGED`, or `PRIVATE_LEDGER_UNCONFIGURED` without the key), so
the per-application details stay private while this repository's ledger names only the private unit's commit and
state. After that record the release also installs or checks the private side's in-cluster release agent, which
will pull its cluster changes instead of this job pushing them; that step never fails a verified release and logs
one generic code (`PRIVATE_AGENT=<code>`), and its desired-state document joins the same ledger commit. A private
application switched to the agent is released by documents the release step publishes with the ledger key and waits
for, so only the release operation receives that key. `home` then compares Home's inputs against R: the
gitlink when this run released it, otherwise the newest released private commit. Home is redeployed (`home-artifact`,
then the lane's `Dashboard deploy` through the Worker release recipe with `forward_only`) for one of the reasons below.
The recipe requires CI to have succeeded at the source and the source to be on `main`; when Home's newest verified
release is from a newer commit (Deploy's `Dashboard deploy` of a later commit), the deploy is superseded
(`release_superseded`) and changes nothing, and the next lane run compares Home's private inputs again:

- `owed`: a CI run on `main` after the commit of Home's receipt and up to the source (of the 30 newest, by the
  checked-out history) ran `Defer Home to the private lane`. Home also counts as owed when the 30 newest runs do not
  reach the commit of Home's receipt, or that commit is not on the run's history;
- `digest`: R's catalogue or compiled policy differs from those of Home's current private commit (the source's
  generator writes both catalogues);
- `force_home`: the dispatch asked for it.

`home` prints `PRIVATE_LANE_HOME redeploy=<b> reason=<owed|digest|force_home|current>`. `Private lane settled` checks
that every step the run needed succeeded (the plan, `admit`, the release when one was selected, the comparison against
the post-release R, Home's archive and deploy when Home was redeployed) and prints `PRIVATE_LANE_SETTLED release=<b>
redeploy=<b> home=<reason>`; anything else, a failed or cancelled release included, fails it with
`PRIVATE_LANE_NOT_SETTLED`. A run `admit` deferred prints `PRIVATE_LANE_DEFERRED reason=busy` from `Private lane
deferred`, and neither a deferred nor a superseded run settles: the next CI run on `main`, the next Deploy run, the
daily run or a dispatch on `main` picks the release up. A failed lane run fails the reconcile that follows it
([Reconciliation follows the lane](#reconciliation-follows-the-lane)).

A dispatch on any other ref is a rehearsal: the same logic for that ref's commit (`plan`, `admit` without the
`superseded` check, `home`, Home's archive and `settle`), while the release and Home's deploy need `main` and are
skipped. Its plan, like any lane plan, needs the ref's pinned private commit on the private `main` and forward of the
released one. Its settle line is `PRIVATE_LANE_REHEARSED go=<b> release=<b> redeploy=<b> home=<reason>`. The owed rule
applies to the branch's history as it would to `main`'s, so a branch that does not hold the commit of Home's newest
receipt reports `owed`.

**Replaying a run.** A run `admit` deferred (`busy`) is replayed by the lane's daily run (cron
`23 15 * * *`, 15:23 UTC, which GitHub often starts late) or by a dispatch of the lane on `main`; the next CI push run
on `main` also picks it up. To repeat a run, dispatch the lane on `main` or use `Re-run all jobs`; both decide afresh.
Never use `Re-run failed jobs` on a lane run: it keeps the earlier `admit` answer, so the release and Home's deploy are
skipped and `Private lane settled` fails. A red CI run does not start the lane; fix it by re-running its failed jobs,
and its success starts the lane again.

**A private application the release left alone.** The private release may keep one application on its running release
while that application is busy, and release the others. Its record then says `deferred`, and the lane run settles. The
daily run and a dispatch on `main` release what is owed, however far `main` has moved on and whatever their plan
selects; the release asks again whether the application is still busy, and defers it again if so. A run after CI does
not retry it, and once a verified record no longer says `deferred`, nothing extra runs.

**Recovery keeps Home's registry and policy with the release.** Home generates its registration and compiled ops policy
from the newest released private source, and Home deploys from the lane whenever the pinned source is not released
yet. If the lane's release fails, Home keeps the registration and policy of the private source that is actually
running, and its deferred deploy stays owed. Once the cause is fixed, a fresh dispatch on `main` releases and then
redeploys Home (`owed` or `digest`); if only Home's deploy failed, the same dispatch finds nothing to release and
redeploys Home.

**Residual overlap.** `admit` defers only while a Deploy run on `main` has reached one of its two jobs that take the
private release lock (`Observer workload access`, then `Data-plane tunnel secret sync`), a Private operations run is
in flight or a host converge runs. Any other Deploy job, a VPS release included, can run while the lane's private
release rolls out; the two are not serialized. A Private operations release that lands between `admit` and the lane's
release can make the in-lock forward check refuse the lane's older source; that run fails `Private lane settled` and
the next run settles.

#### Host converge and the private lock

A host converge (root's agent replacing the host's files, contracts/host-converge-v1) drains Newsletter and holds the
release daemon, so it and a private release do not overlap; the rule is `private_lane.py`'s, both ways, and neither
side waits without a bound:

- While Deploy's `VPS host converge` job or a run of the converge-only dispatch is in flight on `main`, `admit` defers
  a needed private release (`busy`, `Private lane deferred`; a deferral is not a failure, so the reconcile that follows
  stays green) and `private_lane.py source` refuses with `PRIVATE_HOST_CONVERGE_ACTIVE`, so Private operations and
  Private administration fail at once instead of starting. Deploy starts the lane only after its own host converge.
- Before it asks for an attempt, the converge job runs `private_lane.py host-lock`: it waits while a Private
  operations or Private administration run is in flight, another Deploy run on `main` is at its lock jobs, or a lane
  run is at `Admit the private release` or `Private deploy` (or admitted and its release not yet listed); an
  unreadable listing counts as busy. It asks again after 30, 60, 120 and then every 240 seconds, for at most 10
  minutes and never past the job's deadline less the 10 minutes an attempt needs. Still busy, it prints the notice
  `PRIVATE_LANE_BUSY` and the job skips the attempt and succeeds; the daemon keeps the stored intent, and the next
  platform release or a converge-only dispatch tries again.
- Nothing private waits for `vps-production`, and the converge job waits for nothing private without a bound, so the
  two cannot wait on each other.

**Rolling back.** Revert the squash commit that made the lane the only path. The revert brings back CI's own private
release behind the `PRIVATE_LANE` switch, which keeps the release in the lane while the variable is unset; the
docs/ci-cd.md it restores describes moving the release back to CI from there.

### Reconciliation follows the lane

Personal cloud reconcile follows each Private lane run on `main` that concluded `success`, `failure`, `timed_out`,
`startup_failure` or `cancelled`, and each successful `CI and deploy` run on `main` the lane does not follow: a
dispatch (one application's or every application's publication). Deploy's VPS release verifies the running identities
itself, as CI's did; the VPS comparison checks the daemon's accepted release, never main's newer one, and waits for
`vps-production`, so it never reads a release in flight. A CI push completion
is skipped; the completion of the lane run it starts is followed instead. Its `Select current main and requested
operation` job decides that at job level, so every other completion concludes `skipped` and Home passes over it. It
also runs daily and on a dispatch of its own.

GitHub sends no `workflow_run` event for a run that a job's own token dispatched, and Deploy starts the lane that way.
Deploy therefore sets the lane's `start_reconcile` input, and that run's last job dispatches the reconcile with
`lane_run` and `lane_sha`, whatever the run concluded (`PRIVATE_LANE_RECONCILE_STARTED run=<id>`). The reconcile waits
up to two minutes for the lane run to complete and then treats it like any other lane run: the same answers, the same
comparisons, and Home counts it. A start that fails three times only warns (`PRIVATE_LANE_RECONCILE_NOT_STARTED`); the
next lane run or the daily reconcile follows. Infra auto apply does not follow a reconcile started this way, for the
same reason; the next failed reconcile that GitHub started itself brings it.

What a lane run on `main` decided, from its own jobs: it **failed** (it failed, timed out or never started, or it was
cancelled after `admit` answered), it **settled** or **deferred** (`Private lane settled` or `Private lane deferred`
succeeded), or it is **still running past `admit`**, so its own completion decides. Any other run decided nothing: it
skipped every job, `select` stopped it, `admit` found it superseded, it was cancelled before `admit`, or it is still
short of `admit` (its `select` may yet skip or stop it).

For a lane run the job runs `.github/scripts/private_lane.py reconcile`, which prints `PRIVATE_LANE_RECONCILE
result=<success|failure|ignore> reason=<reason>`:

- `success`: `Private lane settled` (`settled`) or `Private lane deferred` (`deferred`) succeeded and the newest
  completed CI run at the run's commit is green. The run then compares what the reconcile after a CI dispatch compares
  (infrastructure, the VPS and resource registration, not the Workers) from that commit while it is still `main`'s
  head, and also the live private sources with the pin; after the lane's own daily run it also compares every Worker,
  as the daily run does.
- `failure`: the run failed (`failure`, `timed_out`, `startup_failure`, or `cancelled` after `admit`) and no newer lane
  run on `main` has decided since. Also `standing`: the newest lane run on `main` that decided failed, and this run is
  an older failed run or one of those passed over below. Nothing else runs, and `Require the private lane result`
  fails with `PRIVATE_LANE_FAILED`.
- `ignore`: a failed run after which a newer lane run settled, deferred or got past `admit` (`newer_run`), and, while
  no failure stands, a run superseded at `admit` (`superseded`), one `select` stopped (`stopped`), one cancelled
  before `admit` (`not_proceeded`), one running again (`running`), or a settled or deferred one whose commit's newest
  CI run is no longer green (`ci_not_green`). Such a run compares nothing, and its reconcile concludes `success` (not
  `skipped`), like the reconcile of a CI run on `main` that a newer push superseded (`A newer main revision exists`)
  and a comparison that finds a newer `main` once it holds its lock ([below](#a-newer-main-under-the-lock));
  Home counts it as a successful reconcile. While a lane failure stands, the answer is `failure` (`standing`) instead.

The daily run and a run after a CI completion run `private_lane.py standing`, which prints `PRIVATE_LANE_STANDING
failed=<b>`: when the newest lane run on `main` that decided failed, they still compare everything they compare and
`Require the private lane result` fails them too. So once a lane run fails, the reconcile stays red until a lane run
settles or defers, and no reconcile run that compares only infrastructure clears it.

A lane run whose `admit` answered `ci_not_green` (the newest completed CI run at its commit, push or dispatch, did not
succeed) fails `Private lane settled` and so fails the reconcile as well. Make that commit's CI green first (re-run the
failed jobs of its push run, whose success starts the lane again, or dispatch CI there successfully), then dispatch
the lane on `main`.

Home watches Personal cloud reconcile, not the lane (`watch = "personal-cloud-reconcile.yml"` in
`config/github-workflows.toml`): a failed lane run raises `actions_reconcile_failed`. Home reads the watched workflows in turn,
up to six per 30-minute refresh, so the alert comes up to one turn (about an hour and a half with fourteen watched
workflows) after the lane run ends, and the next successful reconcile clears it within a tick or two (once a lane run settled or
deferred). Every completed `CI and deploy` run on
`main` also creates a Private lane run (one that skips every job when the lane does not follow it), and each of the two
starts a reconcile run, most of them `skipped`. Home reads the newest 10 completed reconcile runs on `main` and passes
over skipped ones, so a failed reconcile Home has not read yet drops off that page after five CI completions on `main`
between two of its reads, where before the lane it took ten; Home then keeps the state it had.

The private revision check probes each enabled anonymous `/healthz` that the private catalogue registers on its own
Worker domains. An answer that names `worker_sha` or `collector_sha` must carry both. A JSON answer (200 or 503) that
names neither comes from another private service, which is released on its own outside the private release, and is
left out; when no answer reports the identities, the check fails with `PRIVATE_REVISION_PROBE_MISSING`. A service that
does not answer with JSON still fails it with `PRIVATE_REVISION_UNAVAILABLE`.

The private revision check (`.github/scripts/private_revision.py`, in the daily run and after each followed lane run)
counts the pin as settled only when the newest lane run on this `main`'s history whose `Private lane settled`
succeeded worked on a source that pins the current gitlink (and, when the live sources are still the newest release, is
on that release's history), even when the live sources already match the pin. The source is the commit the run's
`Private lane source <sha>` job names, which may be older than the run's own commit (the run's commit for a run from
before that job); a deferral or failure likewise counts for the pin of its run's source. Short of that, a deferral of this pin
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
two clocks), since the lane run a CI completion creates always comes after that run started.

## Checked artifacts

The credential-free artifact matrix builds only selected Worker archives, Linux OCI images and extension ZIPs.
One job, `Build artifact (worker, selected)`, builds every selected Worker archive in a single Bazel invocation
(`artifact.py build-all`) and uploads each as its own `worker-<app>-<tree>`; images and the extension keep a job
each. A Release-All run then takes one runner and one repository cache download for its Worker archives, not one
per Worker against the account's 20 concurrent jobs.
Git identities enter terminal outputs; libraries and ordinary tests remain unstamped.

The `CI gate` requires Changes and every selected check/artifact group to succeed. Failure, cancellation or a skipped
required producer does not pass.

`main` runs queue in one concurrency group. A branch run's group is its own commit, and the next push's `Cancel
superseded runs` job force-cancels the branch's older unfinished push runs, their always() jobs included. A run
cancelled through its concurrency group keeps its always() gate until a runner takes it, which with the account's 20
concurrent jobs busy held the next push's run pending for minutes; a force-cancelled gate ends `cancelled`, never
skipped or green. A branch run's checks hold at most 8 runners at once (`max-parallel`; main runs every group at once):
its other groups wait inside the run rather than in the account's queue, so a `main` job queues behind fewer branch
jobs. The matrix lists the longest groups first, so the ones that wait are short. A `main` run whose next push lands meanwhile is never cancelled; only the one pending run is replaced by the
newer push, whose plan starts from the same cumulative base.

#### Runners for main

GitHub starts queued jobs in the order they were queued and has no priorities. On 2026-12-21, with 15 branches pushed
within the hour, about 100 jobs waited, and every stage of a `main` run waited behind them: one took 67 minutes, and the
releases behind it waited too. So while at least 10 runs are unfinished (branch runs that only wait for one of these
runners included), a branch run's heavy jobs (Bazel groups, artifacts, the private plan and shards, the clean VPS
drill) share 16 runners (`tools/bazel/ci/branch_slots.py`): each takes one of 16 concurrency groups,
`branch-runner-<n>`, which run one job at a time and keep the others in order (`queue: max`). A job that waits for its group is not in the account's queue, so the next `main` job finds a short
queue and a free runner. With few runs unfinished, and always on `main`, every job has a group of its own and starts at
once. The log line is `BRANCH_SLOTS crowded=<true|false> runs=<n>`; a failed count shares nothing. A replay of that
afternoon's jobs gives `main`'s release chain 18 minutes at the median instead of 46 (16 with no queue at all) while
branch runs take about as long as before.

A squash merge gives `main` a new SHA with the branch's code tree (`git rev-parse HEAD^{tree}`). On each `main` push
the Changes job looks for a green branch push run of this workflow with that tree, whose run and `CI gate` succeeded,
and decides how much of it main reuses:

| Scope | When | What main runs |
| --- | --- | --- |
| `full` | That run's plan has main's cumulative base, so it checked the same diff | Only the branch plan's `main_always` leaves (CPU, container and other runner-dependent checks), without Target Determinator; base, release catalog, releases and recipes come from that plan after a check that they equal this commit's (the fast lane below checks only the tree and base). Proto compatibility and the admission history are not compared again: the branch compared the same tree with the same base |
| `partial` | Same tree, another base (typically the push after a failed `main` run) | The normal plan minus the leaves that run already checked green; `main_always` leaves always run |
| `merged` | No run of this tree (`main` moved before the merge), but a pull request squash-merged since the base has a green branch run at its head | The normal plan minus each leaf such a run checked whose inputs are the same at that head as here; `main_always` leaves and releases always run |
| `none` | No such run, or a lookup error (`REUSE_LOOKUP_FAILED`) | The whole plan, as before |

For `merged`, Changes reads the pull request GitHub records as merged by each of `main`'s newest four first-parent
commits since the base (`GET /repos/{owner}/{repo}/commits/{sha}/pulls`, the one whose `merge_commit_sha` is that
commit), proves a green branch run of its head's tree as for `full`, and fetches the head from `refs/pull/<n>/head`
(the branch is deleted on merge); it logs `MERGED_HEADS commits=<n> heads=<n> lookup=complete` (or
`LOOKUP_FAILED`, which keeps the heads found before it). The plan step then runs Target Determinator from each head,
newest first, over only the leaves still selected that its run checked (`main_always` ones excepted), drops those
whose inputs did not change, and logs one `MERGED_REUSE head=<sha> run=<id> proven=<n> dropped=<n>
comparison=compared` line per head; a failed comparison (`comparison=failed`) keeps that head's leaves. A leaf whose
inputs changed since every head, for example because two merged pull requests both touched it, still runs on `main`.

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

Artifacts come from the same run. Worker archives (`worker-<app>-<tree>`) are reused all or nothing: only when that
run's `Build artifact (worker, selected)` job succeeded and every selected Worker's archive is still
unexpired with at least 24 hours left; otherwise main builds them all. The margin keeps "Re-run failed jobs" on a
`main` deploy working, since a re-run reuses the Changes outputs and downloads the archives again. Images and the
Recall extension embed the commit, so they come from that run (with the same margin) only when its head SHA is main's
SHA, and main builds them otherwise. Image and extension publishers read their
own run IDs (`image_artifact_run_id`, `extension_artifact_run_id`), never the Worker archive run, so a main-built
image is never fetched from the branch run. With scope `none` an exact-SHA green branch run can still supply its
still-available artifacts. Missing or expired artifacts are built again instead of being treated as reusable.

The gate never weakens: every check and artifact main still selects is a required producer, and with scope `full`,
`partial` or `merged` the gate also requires the reused run's ID (for `merged`, the newest head's run). A `merged` run
has another tree, so its Worker archives never fit and main builds them. Prepare private verification makes the same lookup (its
`REUSE_SHADOW` line names the run); a `full` decision whose branch run passed Private Bazel marks the pinned private
revision verified (the same tree pins the same gitlink, and the same base gives the same cumulative diff), as an
exact-SHA green run already did. Private Bazel on `main` then runs verified: it checks the pin (reachable, and
moved only forward) and does not repeat the private tests, the compiled ops policy check or the
private Workers' binding check. It plans nothing either, since only the Private lane reads whether the release inputs
changed: the lane's call passes `release: true` and gets that comparison alone. This is the one change on the private side; `sha` mode restores exact-SHA-only private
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
A Docker image ID is not a pullable registry digest. VPS releases receive the pullable digest. The publisher then
attests that digest's build provenance (`actions/attest-build-provenance`, signed with the job's OIDC token and pushed
beside the image), so `gh attestation verify oci://<image>@<digest> --repo <owner>/<repo>` names the run and commit
that published it; the cluster's identity rules never accept these jobs' tokens.

The VPS bootstrap bundle job's package-vps also packs the bundle into one uncompressed tar
([bundle_tar.py](../tools/vps-bootstrap/host-bundle/bundle_tar.py), the `vps-bundle-<sha>` artifact, kept 7 days) and
answers its SHA-256 and size as job outputs. Only that job can set them, while any job of the run could replace an
artifact by name, so the publisher and the signer take the downloaded tar only when it is exactly those bytes.
**VPS bundle publish** pushes that tar, without Bazel or Docker, as the only layer of the tag `vps-bundle-<sha>`
in the public platform package, entrypoint `/bundle/installer/host-agent`
([bundle_image.py](../tools/vps-bootstrap/host-bundle/bundle_image.py); a config and manifest without times, so the same
tar gives the same digest, and a tag that names another image is never moved), and attests that digest as the image
publishers do. The bundle image shares the platform package and CI's provenance with the platform runtime image, so
Deploy refuses it behind a `service-<sha>` tag by its shape (one uncompressed tar layer;
[deploy-state](../tools/deploy-state/README.md)). CI then calls
[VPS host](../.github/workflows/vps-host.yml) once the image is published and attested: its intent job
([host_intent.py](../tools/vps-bootstrap/host-bundle/host_intent.py)) checks the run is on `main`, the commit is on the
first-parent chain of `main`'s live tip and the tar's manifest, `sequence.json` and trust policy are this commit's, its
place and the committed policy, and the manifest lists exactly the tar's files and digests, every path the host agent's
target reads among them (as the agent checks a bundle), then asks for the job's OIDC token with the intent's audience
([contracts/host-converge-v1](../contracts/host-converge-v1/README.md#intent)). The intent job uploads the intent and
its token (which proves only that intent and is not secret) as the `vps-host-intent-<sha>` artifact, kept 30 days, for
Deploy's host converge job ([Host converge](#host-converge)); neither is a job output, since GitHub drops a job output
it takes for a secret, as it dropped the token on the first signed run. The converge job downloads that artifact, pulls
the tag anonymously and runs the bundle's own `host-agent verify` against GitHub's published keys
([host_verify.py](../tools/vps-bootstrap/host-bundle/host_verify.py)), printing its answer as a notice or warning. The publish and intent jobs, and package-vps's pack and tar upload steps, fail the
run when they fail: a run whose bundle or intent did not publish is not green, so Deploy folds nothing from it. The
read-back alone continues on error: it reads GitHub's keys live, and the host agent runs the same `verify` itself before
it acts. These jobs delay the run's releases: the run ends, and Deploy can fold it, only once they end.
Each job's `timeout-minutes` is its script's own deadline plus room for its checkout, download and attestation, so a
slow registry or token service ends as a code rather than a cancelled job: publish 10 (the push gives up after 8
minutes), intent 12 (its git, fetch and curl bounds come to at most 500 seconds), converge 7 (the pull and the agent
end within 5). After the bundle job, the run's end, and the release of whatever it built, waits at most 29 minutes
longer than without them. Recall publishes its
already-built ZIP bytes after checking the Chrome/Orion manifests and source identity, unless only the stamped version
differs from the latest release.

Website's separate release workflow reads and validates the current public content snapshot. Its Bazel root requires
that snapshot explicitly; an unconfigured build cannot silently produce an empty production site. No-change checks
skip publication. Artifact verification, live route/identity verification, release records and rollback remain in
that workflow. Its component code SHA follows the source/build closure declared by Bazel.

## Merging a green branch

A branch is squash-merged once its head commit's `CI gate` passed. When `main` moved after that run, the merging session
fetches both (`git fetch origin main <branch>`) and asks Git alone, without reading GitHub:

```sh
python3 tools/bazel/ci/merge_ready.py <head>
```

| Answer | Then |
| --- | --- |
| `MERGE_READY reason=UP_TO_DATE` or `NO_SHARED_FILES` (exit 0) | Squash-merge that head now (`sha=<head>`); do not merge `main` in and wait for CI again |
| `MERGE_MAIN_FIRST reason=CONFLICT` or `SHARED_FILES` (exit 1, the shared paths listed) | Merge `origin/main` into the branch once (never rebase), wait for its `CI gate`, then ask again |
| `MERGE_MAIN_FIRST reason=ALREADY_ON_MAIN` | Nothing to merge: `main` already contains the head |

Shared files are paths that both the branch (merge base to head) and `main` (merge base to its tip) changed, also when
Git merges them without a conflict: that is where two changes most often meet in one check (a capped registry, a
lockfile, the same paragraph). After one catch-up the next move of `main` rarely touches the same files again, so a
branch merges after at most one extra run instead of chasing `main`. That catch-up run plans incrementally from the
branch's last green commit ([What runs](#what-runs)), so it reruns only the checks the merged `main` commits touched.

`main` itself checks the merged tree. A push whose tree no green branch run had plans its cumulative diff from the last
green `main` commit, minus the checks a merged pull request's green run already passed with the same inputs (scope
`merged` in [Checked artifacts](#checked-artifacts)), and only what passes is released. Changes to different files can still meet in a check that reads both; that check fails on `main`,
nothing it gates releases, and the session that merged fixes `main` at once. It reads the newest `main` run whose head
contains its commit (`git merge-base --is-ancestor`): a newer push replaces a pending `main` run, so the run of its own
squash SHA may never start, and pending or cancelled is not green.

Why not keep each branch on `main`'s newest tree: in December 2026 `main` moved every 5 to 30 minutes while a branch run
took 15 to 45, so catching up seldom converged (one pull request merged `main` in 13 times over three hours), and every
catch-up spent runners from the account's 20 concurrent jobs. GitHub's merge queue is offered only to repositories that
an organization owns. Reuse by whole tree saved little in that traffic, because a `main` run then usually covered
several merges: the last seven `main` pushes that logged a decision were all `NO_GREEN_TREE_RUN`. Scope `merged`
reuses each merged pull request's run check by check instead.

## Desired and observed state

Desired state is `main`: `infra/` for the account's resources, each Worker's `wrangler.toml`, `platform/intent.toml` and
the k3s manifests for the VPS, the app manifests, and `config/github-variables.toml` for the Actions variables every
deploy reads. Observed state is the orphan branch `deploy-state`, which only
[Deploy state](../.github/workflows/deploy-state.yml) writes ([tools/deploy-state](../tools/deploy-state/README.md)):
each release unit's newest verified receipt (its source commit, Worker versions or VPS release and images), the commit
the private lane last settled for the private application, `main`'s newest CI and any newer CI still running,
reconcile, Infra apply and Infra auto apply results, and each variable's live value (a SHA-256 for keys). Home's 发布
tab shows the two sides together, read-only ([Home design §4.4](../dashboard/docs/design.md#44-production-ledger-for-发布)). A record that changes nothing commits nothing, so the branch's history is the history of what
ran. The record goes through the Git Data API with the run's own token, which starts no workflow; `main` is never
written by a bot, since its protection needs a green `CI gate` for every commit.

Desired state per release unit is a fold, recorded on the same branch as `desired.json` by
[Deploy](../.github/workflows/deploy.yml) ([desired state](../tools/deploy-state/README.md#desired-state)). Every green
CI push run on `main` uploads its plan (`bazel-plan-<tree>`), whose base is the previous green run's commit; replaying
the plan's release selection names the units it changed, and each of them should then run that run's commit. Folding
the green runs in order gives the newest commit that changed each unit, and a unit is `converged` when its receipt's
commit is that one or newer. A green CI dispatch on `main` asks again for the Workers it built: each should run from a
release verified after the dispatch. `config/deploy.toml` on `main` is the hand-written half: `controller` (`on`) and the
holds, each of which keeps one unit where it runs until a time at most 30 days ahead. The two writers own
separate files and carry the other's over, so neither erases the other.

With the controller on, Deploy then releases each unit that is `due` or `unknown`. A release that failed is `failed`
until its backoff ends (1, 2, 4 … hours after the failed run, at most a day; [Rollback](#rollback)), then due again; a
newer desired commit releases at once. The units that wait for a failed one wait out its backoff with it, unless a hold
in `config/deploy.toml` keeps it where it runs. CI releases nothing: it builds each selected Worker's archive and
publishes each selected VPS image, and a failed check (a recipe check included) fails the run, so Deploy folds none of
it.

- A Worker (`ui` first, which every other Worker waits for) runs the shared Worker recipe forward only, from the desired
  commit and the archive CI built for that commit's tree, after the units it binds; Model Router also waits for the
  Codex gateway's release and the Newsletter console for the platform release (`ci_jobs.VPS_WAITS`). Home waits while
  its pinned private source is not released yet; the private lane then releases the private application and Home.
- A VPS service (`platform`, which is the Newsletter engine and the Platform runtime, `codex-gateway`, `kv-store`) rolls
  out the pinned image digests using the deployment client at the workflow's `main` revision. The recorded
  source SHA still determines the release ID and the verified receipt. CI publishes each image as
  `ghcr.io/ziyixi/todofy-<service>:service-<commit>` with build provenance; the record resolves the tag to its digest
  (`DEPLOY_IMAGE_MISSING` when there is none) and checks that the provenance names this repository's CI on `main` at
  that commit (`DEPLOY_IMAGE_UNVERIFIED` otherwise), and keeps the pinned digest until the unit's desired commit moves.
  Deploy signs each release with a key derived from the deploy credential and writes it to `rollout.json` on
  `deploy-state`; the VPS release daemon reads that file itself and creates each signed release it has not made, so the
  VPS follows the same ledger even when Deploy's call cannot reach it, and nothing else that writes the public branch
  can release there ([The VPS rollout](../tools/deploy-state/README.md#the-vps-rollout)). The signing job checks that
  `main`'s CI passed at the source and that no newer verified release superseded it. Deploy then asks the daemon for the
  same release and records the verified receipt. The platform release goes on the ledger after Fleet, Model Router, the
  observer access and the tunnel secret. While `VPS_DEPLOY_ENABLED` (for the KV store also `KV_STORE_DEPLOY_ENABLED`) is
  not `true`, the record prints `DEPLOY_VPS_DISABLED <unit>` and releases nothing there. One of the daemon's releases
  runs at a time (`vps-production`), and the daemon itself continues a release it holds. After a platform release, the
  run's host converge job follows in the same group ([Host converge](#host-converge)).

  The Codex gateway and the KV store take no part in that: after Fleet, each one's job pushes and attests its manifests
  at the source commit, [Flux](../platform/flux/README.md) applies them by itself, and the job waits for the running Pod
  and records the same kind of receipt ([flux-release](../tools/flux-release/README.md); groups
  `codex-gateway-production` and `kv-store-production`).
- The website runs its own release workflow, which Deploy asks for unless one is already queued or running.
- The private application (`private`) should run the newest folded green commit and runs the one the
  [Private lane](#private-lane) last settled. While it is behind, Deploy starts the lane on `main`, after its own VPS
  release's private lock users and its host converge, unless a lane run is queued or running; the lane picks its own
  source.

A variable whose live value differs from the file fails the run (`DEPLOY_STATE_VARIABLE_DRIFT <NAME>`) after it is
recorded. `.github/scripts/test_deploy_state_workflow.py` holds the file to exactly the variables the workflows read and
to the scopes a fresh account's bootstrap creates; the bootstrap keeps its own safe starting values (paused, deploys
off), and the file holds the running account's.

## Host converge

Root's host converge agent replaces the VPS host's own files (installer, units, the daemon's code) with the bundle
main's CI published, for the intent CI signed (contracts/host-converge-v1; the daemon's side is the platform deployment
README "Host converge"). GitHub drives it in two places, both in `vps-production`, with the VPS release's credentials,
and neither ever fails its run:

- **Deploy's `VPS host converge` job** (`deploy.yml` `host-converge`) runs once the run's VPS releases end, when the run
  released the platform unit (`platform-deploy` succeeded). Its steps share one deadline, 55 minutes after it starts,
  inside a 60-minute timeout. [host_input.py](../tools/deploy-state/README.md#the-host-intent) finds the
  `vps-host-intent-<commit>` artifact of main's green CI run at the released commit (Deploy reads nothing from the run
  that triggered it) and checks it again: the intent canonical and for this commit and repository, the token's audience
  the intent's, and the tag `vps-bundle-<commit>`, pulled anonymously, exactly the intent's one layer with main's CI
  provenance (`gh attestation verify`). A commit whose CI signed nothing (`HOST_INTENT_NOT_FOUND`) ends the job with a
  notice. Then `host_converge_cli store` hands the daemon the intent, its token and the Newsletter and platform-runtime
  images the run released (SetHostIntent; `HOST_INTENT_UNSUPPORTED` from a daemon without it), the job waits for the
  private release lock ([Host converge and the private lock](#host-converge-and-the-private-lock)), and
  `host_converge_cli start` asks for one attempt (StartHostConverge with the stored intent's etag) and polls the host
  view every 10 seconds until root's answer, the end of the daemon's hold or the deadline. A retryable answer is
  tried again after 30, 60, 120 and 240 seconds while 10 minutes remain. It ends with a notice: `HOST_CONVERGED`,
  `HOST_ALREADY_CONVERGED`, `HOST_PENDING` (the deadline, a broken connection or a hold the daemon did not end; never a
  success, and the daemon carries on), `HOST_UNARMED`, `HOST_INTENT_UNSUPPORTED`, `HOST_INTENT_SUPERSEDED`,
  `PRIVATE_LANE_BUSY`; or a warning with the code. The job also continues on error.
- **The converge-only dispatch** ([VPS host converge](../.github/workflows/vps-host-converge.yml), `workflow_dispatch`
  on `main` while `VPS_DEPLOY_ENABLED` is `true`) asks again for the intent the daemon already stores: the same lock
  wait, then StartHostConverge against the stored etag (`HOST_INTENT_MISSING` when there is none). It signs and stores
  nothing; CI's call of [VPS host](../.github/workflows/vps-host.yml) stays the only signer, and vps-host.yml keeps no
  trigger of its own. It is for the first converge after root's agent is armed and for a manual retry.

While a converge holds the daemon, a new VPS release waits: Deploy's release asks again every 30 seconds within its own
window (`HOST_CONVERGE_IN_PROGRESS`), and a reconcile repair waits for the converge's answer within its budget or
answers `not compared` ([A newer main under the lock](#a-newer-main-under-the-lock)).

**The longer `vps-production` hold.** The converge job holds `vps-production` for up to an hour after the VPS releases.
GitHub keeps one running and one pending job per concurrency group and cancels the pending one when another arrives,
so an older pending VPS job is replaced more often than before: a platform release superseded this way waits for the
next Deploy run that releases the platform unit (the next platform change, or the hourly run while the unit is still
due). The Deploy run itself also lasts that much longer, and Deploy runs on `main` share one group too, so the next
run's releases (Workers included) start only after it; GitHub again keeps only the newest pending run, which is the one
that matters, since every run reads the desired state afresh.

## Secrets from 1Password

Every Actions secret is a copy of a 1Password item. `config/github-secrets.toml` names each secret a workflow reads and
its scope (the production environment, or the repository for the few that a job outside the environment reads), and
[Secrets sync](../.github/workflows/secrets-sync.yml) copies the items into GitHub with a read-only service account
([tools/github-secrets](../tools/github-secrets/README.md)). A run reads only the items that changed since the last
one, so the hourly runs stay far inside 1Password's request limits, and the deploys themselves read GitHub's copies as
before. A secret changed or deleted on GitHub is put back from 1Password and fails the run, a secret the file does not
name fails it and stays, a name under `[optional]` may stay unset on both sides, and a name under `[retired]` is
deleted. `.github/scripts/test_github_secrets.py` holds the file to the names the workflows read and allows no other
code to write a GitHub secret [规则 SECRETS].

## Production ordering and recovery

Publishing is restricted to `main`, after the gate, under each application's existing production lock. A Worker
release waits for the release of every other unit one of its Workers binds (a service binding or a Durable Object
another script hosts), so a callee's new entrypoint is live first: Model Router precedes its callers, Todofy precedes
Tasks, Tasks precedes Watch, Storage precedes the apps that bind its `BackupObjects`, and Home waits for every app it
binds. A binding that closes a cycle (one [rebuild_order.py](../tools/service-catalog/rebuild_order.py) would deploy as
a placeholder) does not order. The plain Worker release jobs are generated from the bindings
([ci_jobs.py](../tools/service-catalog/ci_jobs.py)) into `deploy.yml` (regions `controlled-deploys` and
`controlled-outputs`), with the VPS releases no binding names (`ci_jobs.VPS_WAITS`). A new app's job appears when
`catalog.py` runs. Home's job is generated too (`deploy.yml` region `home-deploy`): it waits for every unit it binds,
each that releases in the run having to succeed first, and holds for a pending private release. The website and the
VPS releases keep hand-written jobs (`ci_jobs.HAND_KEPT` says why for the website). The
recipe's step that runs a unit's own release action is generated the same way (`worker-release.yml` regions
`release-steps` and `release-url`), from the inputs that action declares; a unit without an action of its own gets the
standard one, which `catalog.py` writes from the app's files
([service catalog](service-catalog.md#generated-outputs-and-consumers)). Every release unit, as generated:

<!-- BEGIN service-catalog release-table -->
| Release unit | Deploy job | Waits for | Release action |
| --- | --- | --- | --- |
| `mail-hero` | `mail-hero-deploy`, generated | `todofy`, `mailsort`, `storage`, `ui` | [`release-mail-hero`](../.github/actions/release-mail-hero/action.yml) |
| `todofy` | `todofy-deploy`, generated | `model-router`, `storage`, `ui` | [`release-todofy`](../.github/actions/release-todofy/action.yml) |
| `dashboard` | `dashboard-deploy`, generated; left to the private lane while its private source is pending | `mail-hero`, `todofy`, `links`, `watch`, `website-relay`, `fleet`, `mailsort`, `recall`, `tasks`, `personal-mcp`, `model-router`, `newsletter-console`, `storage`, `ui`, `money` | [`release-dashboard`](../.github/actions/release-dashboard/action.yml) |
| `links` | `links-deploy`, generated | `storage`, `ui` | [`release-links`](../.github/actions/release-links/action.yml) |
| `watch` | `watch-deploy`, generated | `tasks`, `storage`, `ui` | [`release-watch`](../.github/actions/release-watch/action.yml) |
| `website-relay` | `website-relay-deploy`, generated | `ui` | [`release-website-relay`](../.github/actions/release-website-relay/action.yml) |
| `website` | hand-written: a static site published by the website repository's workflow | `ui` | — (its own workflow) |
| `fleet` | `fleet-deploy`, generated | `ui` | [`release-fleet`](../.github/actions/release-fleet/action.yml) |
| `mailsort` | `mailsort-deploy`, generated | `model-router`, `storage`, `ui` | [`release-mailsort`](../.github/actions/release-mailsort/action.yml) |
| `recall` | `recall-deploy`, generated | `ui` | [`release-recall`](../.github/actions/release-recall/action.yml) |
| `tasks` | `tasks-deploy`, generated | `todofy`, `storage`, `ui` | [`release-tasks`](../.github/actions/release-tasks/action.yml) |
| `personal-mcp` | `personal-mcp-deploy`, generated | `todofy`, `watch`, `recall`, `tasks`, `storage`, `ui`, `money` | [`release-personal-mcp`](../.github/actions/release-personal-mcp/action.yml) |
| `model-router` | `model-router-deploy`, generated | `ui`, `codex-gateway` | [`release-model-router`](../.github/actions/release-model-router/action.yml) |
| `newsletter-console` | `newsletter-console-deploy`, generated | `ui`, `platform` | [`release-newsletter-console`](../.github/actions/release-newsletter-console/action.yml) |
| `storage` | `storage-deploy`, generated | `ui` | [`release-storage`](../.github/actions/release-storage/action.yml) |
| `ui` | `ui-deploy`, generated | — | standard, generated |
| `money` | `money-deploy`, generated | `storage`, `ui` | standard, generated |
<!-- END service-catalog release-table -->
Newsletter's independent image and Platform's image finish before their paired VPS release. The Codex gateway and the
KV store each release independently; the KV store's release also needs the repository variable
`KV_STORE_DEPLOY_ENABLED=true` beside `VPS_DEPLOY_ENABLED`. Website keeps its own content/publication lock.

The shared [Worker release recipe](../.github/workflows/worker-release.yml) selects source under the lock, compares
actual configuration, preserves owner pauses, runs hostname guards, applies the existing migrations, publishes and
verifies provider identities. With `check_only` it stops after that comparison (Model Router still runs its read-only
owner-connection check), which is what a recipe check runs. Drift repair uses the last verified source and the same
recipe; it can rebuild that fixed source with Bazel without relying on an old Actions artifact still being retained.

Each app's `release-<app>` action writes and removes its own secrets file and runs only the probes that app alone has.
The steps the apps share (workspace install and config read in `worker-prepare`; dry run and bundle-size check, hostname
guard, migrations and deploy, version and Access probes in `worker-deploy`) take the app's differences as literal
inputs. Todofy's two Workers and the website relay keep their own recipes, and the four VPS images share
`publish-image`.

Cloudflare access is split by purpose. Worker and website releases, their checks and repairs, and the account
inventory comparison use only the production `CF_DEPLOY_TOKEN` (Workers, D1, R2 read, the zone's Worker routes, zone
and DNS read). The broader `CF_API_TOKEN` stays with infrastructure: Infra apply, the reconcile's infrastructure
comparison and the private release. Mail Hero deploys with `CF_DEPLOY_TOKEN` too, and Home's analytics keep their own
read token. A release job never names `CF_API_TOKEN`, even as a fallback, because every secret a job references
reaches its runner. The deploy token's exact permissions are in
[Cloudflare initialization](../tools/cloud-bootstrap/README.md#cloudflare-token-权限).

The daemon itself continues a held immutable VPS release; no workflow resumes it or publishes replacement images
for it.
The existing bootstrap, draining, admission and persistence rules continue to apply.

After merging a green branch ([Merging a green branch](#merging-a-green-branch)), wait for the resulting `main` SHA's
publication **and** its matching Personal cloud reconcile. A branch check, image build or upload alone does not prove
production is running the revision or that drift is resolved.
The reconcile after a CI dispatch, or after a Private lane run that CI or a dispatch started, does not compare
Workers: Deploy's release jobs verify the Workers it publishes, and every Worker is compared in the daily run, also after
the lane's own daily run when that run settled or deferred and `main` has not moved on (so it fails on the Worker
drift the daily run found instead of clearing that run's failure), or in a manual `check`. A daily lane run
the reconcile passes over (stopped, superseded or `ci_not_green`), or one after which `main` moved on, compares
nothing and its reconcile still concludes success, as does a comparison that finds a newer `main` once it holds its
lock ([A newer main under the lock](#a-newer-main-under-the-lock)).

### Rollback

Green CI does not prove a release works in production, so every Worker release checks it after the deploy: the one
version at 100% is this commit's (`tools/deploy-probes/production.sh`), Access answers anonymous requests, the app's own
probes pass and `control.py record` verifies the provider identities. When any of those, or a later deploy of the same
release, fails, the recipe's last step puts the Workers back
([worker_rollback.py](../tools/cloud-release/worker_rollback.py)). Just before each Worker deploy, the release notes the
version the Worker serves in a ledger file on the runner; the rollback takes the noted Workers, the last deployed first,
back to those versions with `wrangler rollback` and reads each deployment until that version serves 100%. A Worker stays
on its new version, and every Worker deployed before it with it, when the release applied a D1 migration to it (the old
code may not read the new schema, so it is fixed forward), when it served no single version before (a first deploy or a
split deployment), when the version before was deployed with an owner's switch that allows more than its GitHub variable
does now (`reason=owner_stop`) or when Cloudflare refuses the rollback (a Durable Object class change). A version
carries the variables and secrets it was deployed with, so the switches are compared first: a failed release never ends
a pause it brought. A Worker counts as still on its previous version (`already_previous`, a deploy that never went
through) only when Cloudflare answers that after every wait. The log gets only fixed codes, Worker names and version ids
(`WORKER_PREVIOUS`, `WORKER_ROLLED_BACK`, `WORKER_ROLLBACK_SKIPPED <worker> reason=…`,
`WORKER_ROLLBACK_FAILED <worker> reason=…`).

The release job stays failed and writes no receipt. The next record reads that run's release jobs (the run that
releases names itself in `desired.json`'s `run`) and marks the unit `failed` with its count (`failures`): it is not
released from the same commit again until 1, 2, 4 … hours after the failed run started, at most a day, and every Deploy
run fails while one waits (`DEPLOY_RELEASE_FAILED <unit> source=… failures=… retry_at=… run=…`), so Home opens
`actions_deploy_failed`, which the ops fix runs take up, and 发布 shows the unit 卡住. A newer desired commit (the fix
merged) releases at once, and a successful release clears the count. Bound resources (D1 rows, Durable Object storage,
R2, KV) are never rolled back.

The daily repair keeps to the same rule. A Worker kept on its new version has no receipt, so the repair selects the
commit before it; when the database's newest applied migration is not in that source it changes nothing and stops with
`D1_AHEAD_OF_SOURCE`, and the next release of the newer commit fixes it forward.

A VPS release verifies on the VPS itself: the daemon marks it ready only once the running digests, build and health
match. When its images do not come up (it stopped again while installing, applying or verifying them after
`rollback_after` continuations in `platform/intent.toml`), the daemon sends it back to the workloads' previous ready
images, runs them through the same steps and ends ready on them
([Convergence](../platform/src/personal_cloud/deployment/README.md#convergence)). The release then answers
`RELEASE_ROLLED_BACK`, so Deploy's job fails with that code, the unit waits as above and that commit is never released
again; the next commit that changes the unit is.

### A newer main under the lock

A comparison job (infrastructure, the VPS, each Worker) that reaches its production lock, which it may wait for behind
a release or another reconcile, checks that `main` is still the revision the run compares. When `main` has moved on,
the run compares nothing there, as the `context` job does for a newer `main` before any lock: the infrastructure and
VPS jobs record `superseded=true`, say so in the run summary (`A newer main revision arrived while this job waited for
the ... lock`) and skip every later step, and a Worker comparison's `prepare` answers `superseded=true`, so every step
that compares, builds, deploys or records skips (the source checkout and its tree read still run; only the
selection step's log says so, with `reconcile_superseded`; the run summary has no
line for it). Each concludes `success`, and Require resolved infrastructure drift passes only for that flag with no
state at all. A plan the comparison reached is judged as before: `needs_manual` and `repairable` still fail it, and so
does any failure of the job. The infrastructure and VPS rechecks fail with `RECONCILE_MAIN_UNVERIFIED` when either
revision is not a full commit SHA, and a failed `gh api` read of `main` fails them before that with gh's own error.
Require the private lane result still fails for a lane failure that stands.

What a run passed over is compared again later, but not equally soon. The newer `main`'s own reconcile, after its CI
or the lane run that follows it succeeds, compares infrastructure and the VPS. A Worker is compared only by the daily
run, the reconcile after the lane's own daily run and a manual `check` or `repair`, as the paragraph before this
section says, so a Worker comparison passed over in one of them waits for the next. Home counts a passed-over run
that GitHub started (daily, or after CI or the lane) as a successful reconcile, so it clears a standing
`actions_reconcile_failed`, including one for Worker drift the previous daily run found, which the reconcile after the
lane's daily run would otherwise keep failing on. A green run is evidence of no drift only for the comparisons that
ran: check the summary for the line above and each Worker job for a skipped comparison.

**The host under the lock.** The reconcile never starts a host converge, and the host's state never makes it red. Its
VPS `check` also reads the daemon's host view and prints it as one notice, `::notice title=VPS host::armed=<b>
intent=<b> converge=<phase> code=<code> holding=<b> agent=<state> …` (or `read=<code>` when there is no view). A
`repair` that finds a host converge holding the daemon (`HOST_CONVERGE_IN_PROGRESS`; the plan read is never held) waits
for its answer, reading the host view every 30 seconds, and compares again; when the hold outlasts the job's budget less
15 minutes it repairs nothing and answers `not compared` (`::notice title=VPS reconcile::not compared:
HOST_CONVERGE_IN_PROGRESS`), and the job passes. An owner's `resume` waits the same way and fails when its budget ends.
Deploy's host converge jobs hold `vps-production` themselves, so a reconcile meets a hold only when the daemon carries
an attempt on after its job ended (`HOST_PENDING`).

An owner's VPS `resume` and Worker `record` still fail with `RECONCILE_MAIN_CHANGED` there: they finish one held
release or receipt, which the owner dispatches again on `main`. A release never takes this path: Deploy, the lane and the
recipe check do not pass `expected_main_sha`, and a forward release whose source is no longer the newest is the
Private lane's own `release_superseded`.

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
