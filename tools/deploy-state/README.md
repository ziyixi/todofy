# Deploy state

Desired state is `main`: the OpenTofu files under `infra/`, each Worker's `wrangler.toml`, the VPS services' manifests, the
app manifests and `config/github-variables.toml`. Observed state is what production runs now. `deploy-state` writes the
observed state into the orphan branch `deploy-state` of this repository, so both sides are in git and a page or a check
can put them side by side ([CI/CD](../../docs/ci-cd.md#desired-and-observed-state)).

- `state.py`: the job. It reads GitHub's own records only, never Cloudflare or the VPS.
- `history.py`: the releases of the last two weeks, which `releases.json` alone would forget.
- `desired.py`, `same_content.py`, `infra_unit.py`, `infra_newest.py` and `.github/workflows/deploy.yml` determine
  [what should run](#desired-state).
- `.github/workflows/deploy-state.yml`: runs it on `main` after each CI, Deploy, private lane, reconcile and Infra
  apply run that did not skip, every six hours and on demand; on any other branch it only reads and prints.
- Home's 发布 tab reads the branch (`desired.json` beside `releases.json`) and shows each unit's desired commit next to
  the one it runs ([Home design §4.4](../../dashboard/docs/design.md#44-production-ledger-for-发布)).

## What the branch holds

| File | What |
| --- | --- |
| `releases.json` | Per release unit (each Worker release unit and each VPS service of the app manifests): the source commit of its newest verified receipt (task `deploy:<unit>`, environment `production`), when it was verified, the run that verified it, and the Worker versions or the VPS release and image digests it verified; `unverified` when a newer receipt has no success status yet. `private`: the parent commit the newest settled run of the [private lane](../../docs/ci-cd.md#private-lane) worked on (its job `Private lane source <commit>`; the lane released every private change up to it, or found none), when it settled and its run; `unverified` (with `run_id`) for a newer lane run still running, deferred behind the private release lock or failed (then with `ended_at`, when it ended). Without a settled run among the lane's 6 newest that did not skip, the newest successful private release record stands in |
| `history.json` | The releases of the last 15 days, by the `main` commit they were built from, newest first: when the commit was merged (`merged_at`) and when `main`'s CI finished it (`checked_at`), when each unit's release was verified (`units`) and, for one that failed first, at which attempt (`attempts`, from `desired.json`'s `failures` and `retried`: a failed release leaves no receipt). `history.py` adds each release `releases.json` newly names and keeps the file's older ones; a private sub-unit goes by its opaque id. A release replaced before the next record is missing. Home's 发布 page draws its timeline from it |
| `checks.json` | `main`'s newest CI run that succeeded or failed with each release unit's deploy job conclusion in it (`skipped`: that run did not release it; empty since CI releases nothing, and `desired.json` holds each unit's convergence), a newer CI run on `main` still running, the newest reconcile whose `Require resolved infrastructure drift` job decided after a comparison (a run whose comparison passed over a newer `main` found under its lock compared nothing and is passed over) (its `infrastructure` result, and as `comparison` whether the comparison job itself completed: a failed comparison reached no verdict), the newest successful Infra apply and Deploy's newest own apply (`infra_auto_apply`, from `desired.json`) |
| `variables.json` | Each variable of `config/github-variables.toml`: its live value (only a SHA-256 for a key) and `match` or `drift` |
| `README.md` | What the branch is |
| `desired.json` | Written by Deploy, not by this job ([Desired state](#desired-state)); each record carries it over unchanged |

The branch's tree is replaced by each record (apart from `desired.json`, which the other writer owns), and a record
that changes nothing commits nothing, so its history is the history of what ran. Each commit names the `main` commit
that recorded it (trailer `Deploy-State-Source`). Nothing reads the time of a run from the branch; the timestamps in it
are the receipts' and runs' own.

## Variables

`config/github-variables.toml` declares every Actions variable a workflow reads and the value production should have.
The workflow passes each live value to the job by name (`DEPLOY_STATE_VAR_<NAME>`; GitHub offers no other way, and
`toJSON(vars)` is not allowed), and a value that differs fails the run with `DEPLOY_STATE_VARIABLE_DRIFT <NAME>`, after
recording it. Change a switch in the file in the same change as on GitHub. `.github/scripts/test_deploy_state_workflow.py`
holds the file, the workflow and every workflow's `vars.<NAME>` reads to the same names, and the fresh-account defaults
of `tools/cloud-bootstrap/github_config.py` to the same scopes.

## Loops and writes

The commit goes through the Git Data API with the workflow's own token (`contents: write` on that job only). GitHub
starts no workflow for a push made with that token, so a record never starts CI or itself. Only this job and Deploy
write the branch, and `main` never changes: its protection requires a green `CI gate` for every commit, which a record
could not have without running CI.

## Settings that waited for a release

A setting in a new format is published only once the version in production can read it
([Settings](../../docs/ci-cd.md#settings)). `state.py --github-output` compares the version each setting's reader runs
with the one the branch named before (`SETTINGS_WORKFLOWS`), and the job `Publish the settings that waited for a
release` starts the workflows of those that changed. They write nothing when nothing waits.

## Output

Fixed codes and counts: `DEPLOY_STATE releases=<n> none=<n> unverified=<n>`, `DEPLOY_STATE_VARIABLES drift=<n>` and one
`DEPLOY_STATE_VARIABLE_DRIFT <NAME>` per differing variable, then `DEPLOY_STATE_PUBLISHED <commit>` or
`DEPLOY_STATE_UNCHANGED`. A failed read prints `DEPLOY_STATE_ERROR <code>` and publishes nothing (exit 2); drift exits 1.

## Local use

```sh
GITHUB_REPOSITORY=ziyixi/todofy GITHUB_TOKEN=$(gh auth token) PYTHONPATH=tools/cloud-release \
  python3 tools/deploy-state/state.py
```

reads and prints without the variables (they are readable only inside a workflow) and writes nothing.

## Desired state

`desired.py`, run by [Deploy](../../.github/workflows/deploy.yml) after each CI run on `main`, hourly and on demand,
writes `desired.json`: the commit each release unit should run, and whether production runs it. It is the one place
every Deploy release reads what to run.

- **The hand-written half** is `config/deploy.toml` on `main`: `controller`, the `[[hold]]` list and the `[[busy]]`
  list (times around which a unit's own release waits; only checked here, [Busy times](../../docs/ci-cd.md#busy-times)). With `on`, Deploy
  releases every unit that does not run what it should; `shadow` only records, which pauses every release (CI has no
  release jobs). A hold keeps one unit where production runs it until `until`, at most 30 days ahead; an expired hold is
  ignored and logged `DEPLOY_HOLD_EXPIRED <unit>`. A hold on Home (the private lane also releases it) fails the record
  (`DEPLOY_HOLD_UNIT_UNCONTROLLED`), and
  so does a rollback `source` while the controller is on (`DEPLOY_HOLD_ROLLBACK_UNSUPPORTED`: releases are forward only).
  An unknown unit, a bad field or a longer hold fails it too, and so does a `[[busy]]` that is not one.
- **The folded half** comes from `main`'s green CI push runs. Each uploads its plan (`bazel-plan-<tree>`, kept 7 days),
  and its base is the previous green run's commit, so the plans chain. Deploy replays each plan's release selection with
  CI's own functions (`tools/bazel/ci/releases.py`: the changed units, the shared recipe's canary, `Release-All`, and the
  recipe's other users, recorded as `check`) and sets each released unit to that run's commit. Runs are folded oldest
  first, at most 20 per record. GitHub's run list filtered by status can lag half an hour and more behind a run, so
  the 10 newest runs are read unfiltered too and kept when they succeeded; every other run list here, the release
  checks' (`control.py`, `private_lane.py`) and Deploy's two in-flight checks (Website, private lane) is read unfiltered
  and picked by its runs' own status or conclusion. A run not after the folded commit is skipped; a plan whose base is
  not the folded commit or one of its ancestors leaves a gap, and every unit is then set to that run's commit
  (`DEPLOY_DESIRED_CHAIN_RESET`), which can only make a unit look behind, never ahead. A plan that has expired or cannot
  be read stops the record. The first record (or one after a format change) starts from what runs, as of the newest
  green run.
- **Dispatches.** A green CI dispatch on `main` (`app=<name>`, `both`, `all`: after a deploy variable changed, or for a
  rebuild) names the Workers it built archives for (`worker-<unit>-<tree>` in that run) and the VPS services it built
  images for (`<service>-image-<commit>`). Each of them should then run the
  dispatch's commit (or the newer one it already should) from a release verified at or after the dispatch was created
  (`after`); `dispatch` keeps the newest dispatch run followed, and the first record takes the existing ones as history.
  `DEPLOY_DESIRED_DISPATCH run=<id> units=<n>` per dispatch followed.
- **The judgement** per unit (`convergence`): `converged` when its newest verified receipt is the desired commit or a
  newer one (GitHub's comparison) and, after a dispatch, verified at or after it; `due` otherwise, `held` under a hold
  it already meets, `unknown` with no verified receipt, `untracked` for what is published without a receipt (the browser
  extension). Units are the receipts' units: each Worker release unit, each VPS service (`target = "vps"` in its
  `app.toml`), `website`, `infra` and `private`.
- **The infrastructure** (`infra`, `infra_unit.py`) comes first: Deploy applies `infra/` before it releases a Worker,
  so a new application finds its bucket, database and login. It is `due` when the `infra/` tree of the newest folded
  green commit is not applied yet, or when a reconcile found drift since the last apply (`after`; one that a job's own
  token dispatched does not count, so a drift that comes straight back gets one apply, not a loop). `applied` is what
  Deploy applied last; a newer reviewed Infra apply counts as well, and a commit behind it is never applied again. A
  plan that would remove something is held and counts as applied (`held`): the reconcile keeps reporting it
  ([infra](../../infra/README.md#apply-p4)). A failed apply waits for a newer green commit or the backoff of a failed
  release, whichever comes first, and holds no other unit. The job asks again under the infrastructure lock whether its
  commit is still the newest (`infra_newest.py`): a job run again after a later record, or one that waited while an
  Infra apply from a newer commit ran, applies nothing.
- **The private application** (`private`) should run the newest folded green commit: the private lane releases from
  main's newest green commit, whatever changed. Its entry also names the private commit that commit's tree pins
  (`gitlink`, read once per green commit). It runs the commit the lane last settled (`releases.json`), so it is `due`
  from a new green commit until the lane has settled it, usually within minutes. Pause-only opaque per-application
  holds (`unit = "private:<16hex>"`, generated locally via the private obfuscation helper) may be listed in
  `config/deploy.toml`. The private release applies them. A rollback `source` is refused there too.
  The newest verified `environment=private` receipt may also carry salted `private_units` (per unit its commit and
  what the lane did with it, one of `released`, `unchanged`, `held` or `deferred`, with the reason) and `private_workflows` (scheduled
  private workflow status) keyed by 16-hex HMAC identifiers, which Home unblinds via `PRIVATE_CATALOG`. Plaintext
  per-application records stay in the private repository's own `deploy-state` branch
  ([Admit, release and Home](../../docs/ci-cd.md#admit-release-and-home)). A held or deferred unit with no
  current hold of its own makes the private application due even on the same commit. Waiting adds no failure.
- **The VPS images.** Each VPS unit's entry also names the image its commit should run (`image`, by digest). CI
  publishes it as `ghcr.io/ziyixi/todofy-<unit>:service-<commit>` with build provenance, or as `<unit>-<commit>` in the
  platform's package ([why](../../docs/service-kit.md#releasing-to-the-vps)). The record reads the tag's manifest and
  digest from the registry (anonymously: the packages are public; `DEPLOY_IMAGE_MISSING`, `DEPLOY_IMAGE_UNREADABLE`)
  and checks with `gh attestation verify` that the provenance names this repository's `ci.yml` on `main` at that commit
  (`DEPLOY_IMAGE_UNVERIFIED`), then pins the package's image by that digest. A pinned entry keeps its digest until its
  commit (or `after`) changes; a failed lookup logs `<code> <unit> source=<commit>` and is tried again by the next
  record.
- **Unchanged public services.** `same_content.py` compares a newly selected push with the verified running
  release of Books Convert, Codex Gateway, KV Store or Newsletter. The receipt must match the prior desired
  commit and the exact workload and image digest. A newer pending receipt prevents reuse. The candidate must
  pass the same image pinning and provenance checks as a normal release.
  - The ordered layers and runtime configuration must match. The comparison verifies the manifest, configuration
    and final identity layer against their digests, then ignores only the image revision label and the matching
    `source_sha` field in that service's `build-info.json`. Access policy, other labels, commands, environment,
    file permissions and all other layer content still count. The Git identities of the entire
    `platform/k3s/<unit>` directory and the service's `app.toml` must also match.
  - When they match, the entry keeps the running source, run and pinned image, and records the newer checked
    `source` and `run` under `same`. This also keeps the current Pod template and request ID. The next selected
    commit compares against the running release again. If its receipt ceases to match, the newer source returns
    to normal pinning. `DEPLOY_DESIRED_SAME` records a match. An unreadable comparison logs a fixed
    `DEPLOY_DESIRED_UNCOMPARED` code and continues with the normal release.
  - A change to a Secret reference or version in the release files counts. The four services read existing
    operator-installed resources. After separate maintenance, use the explicit CI dispatch for a fresh release
    or the [existing restart procedure](../../docs/ci-cd.md). A dispatch takes the latest selected source
    and requires fresh verification even if the program is identical. Platform always follows its normal
    release path because it also updates access and synchronizes a Secret.
- **The releases** (`release_plan`, written with `--github-output`): for each unit that is `due` or `unknown`,
  `<unit>_deploy=true` and `<unit>_source` (the desired commit).
  - A Worker also gets `<unit>_run`, the run that kept the Worker archive CI built for that commit's tree (a `main` run
    first, else the green branch run `main` reused). Deploy's job for the unit calls the shared release recipe with
    `forward_only` and `require_ci_success`, after the units it binds, the `ui` canary and the VPS releases of
    `ci_jobs.VPS_WAITS`.
  - A VPS unit gets `<unit>_image`, its pinned image (`DEPLOY_IMAGE_UNPINNED <unit>` releases nothing while it is
    missing), and `platform` also `platform_gitlink`, the private commit its source pins, for the observer access and
    tunnel secret that precede it. Deploy hands the release to Flux ([flux-release](../flux-release/README.md)), each
    unit by itself. While `VPS_DEPLOY_ENABLED` is not `true`, the record
    prints `DEPLOY_VPS_DISABLED <unit>` and releases nothing there.
  - The website gets only the flag: Deploy asks for a Website release unless one is queued or running.
  - The private application gets only the flag too: Deploy starts the private lane on `main` (job `Start the private
    lane`, after this run's own private release lock users) unless a lane run is queued or running there
    (`PRIVATE_LANE_IN_FLIGHT runs=<n>`, then `PRIVATE_LANE_STARTED`). A lane run that failed counts like a failed
    release job: `failures` takes the newest failed lane run of the desired commit (once per run), and the same backoff
    applies.
  A skipped release stays `due` and the next record tries again. A failed one (its job failed or timed out; the
  Workers went back, [Rollback](../../docs/ci-cd.md#rollback)) waits: a run that releases writes its id as `run`, and
  the next record reads that run's release jobs (`state.deploy_jobs`) into `failures` (per unit the desired commit,
  how many runs failed it, when the last one ended and its id). While the unit is still due to run that commit it is
  `failed` (with `failures`, `failed_at`, `retry_at`) until 1, 2, 4 … hours after that end, at most a day (less 10
  minutes, so the hourly run retries), releases nothing and fails the Deploy run (`Fail while a release waits after its
  failure`); then it is due again (`DEPLOY_RELEASE_RETRY`). A newer desired commit or a successful release ends it;
  a job that only waited for a busy time to end does not.
  Until then its output is `<unit>_deploy=failed`, not `false`, so the units whose Deploy jobs wait for it stay `due`
  and are not released ahead of it, while every other unit goes on; a hold on the failed unit lets them go.
  After a successful release `retried` keeps the commit and the attempt that succeeded for `history.json`, while the
  unit runs that commit.
  A Worker without a verified release so far holds no other Worker: it is named in the output `unreleased`, the
  Workers that bind it go on, and the release of each leaves a placeholder for it
  (`tools/cloud-release/placeholders.py`) until its own succeeds. The jobs of a VPS service and of the website still
  wait for it, since only a Worker's release leaves placeholders.
  An archive older than 7 days is gone:
  `DEPLOY_ARTIFACT_MISSING <unit>`, and the unit waits for its next change or a CI dispatch. Home also needs
  `dashboard_gitlink` (the private commit its source pins): while that is not released (`private_source.py pending`,
  failing closed), Deploy leaves Home to the private lane, which releases the private application and then Home.

Output: `DEPLOY_DESIRED controller=… green=<commit> folded=<n> units=<n> due=<n> held=<n> unknown=<n> failed=<n>`, a
`DEPLOY_DESIRED_DUE <unit> desired=<commit> observed=<commit>` per lagging unit, `DEPLOY_RELEASE_FAILED <unit> source=…
failures=<n> retry_at=… run=<id>` or `DEPLOY_RELEASE_RETRY <unit> source=… failures=<n>` per failed release,
`DEPLOY_DESIRED_INITIALIZED`, `DEPLOY_DESIRED_SKIPPED` and `DEPLOY_DESIRED_CHAIN_RESET run=<id>` when they happen,
`DEPLOY_RELEASE <unit> source=… run=…` per release this run makes, then `DEPLOY_DESIRED_PUBLISHED <commit>` or
`DEPLOY_DESIRED_UNCHANGED`; a failure prints `DEPLOY_DESIRED_ERROR <code>` and publishes nothing (exit 2).

```sh
GITHUB_REPOSITORY=ziyixi/todofy GITHUB_TOKEN=$(gh auth token) GH_TOKEN=$(gh auth token) \
  PYTHONPATH=tools/cloud-release:tools/bazel/ci python3 tools/deploy-state/desired.py
```

reads and prints the next record without writing it.
