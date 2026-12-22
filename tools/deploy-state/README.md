# Deploy state

Desired state is `main`: the OpenTofu files under `infra/`, each Worker's `wrangler.toml`, `platform/intent.toml`, the
app manifests and `config/github-variables.toml`. Observed state is what production runs now. `deploy-state` writes the
observed state into the orphan branch `deploy-state` of this repository, so both sides are in git and a page or a check
can put them side by side ([CI/CD](../../docs/ci-cd.md#desired-and-observed-state)).

- `state.py`: the job. It reads GitHub's own records only, never Cloudflare or the VPS.
- `history.py`: the releases of the last two weeks, which `releases.json` alone would forget; `history-seed.json` is
  where its first record started.
- `desired.py` and `.github/workflows/deploy.yml`: what production should run ([Desired state](#desired-state)).
- `rollout.py`: the VPS releases Deploy signed for the VPS release daemon, which pulls them ([The VPS rollout](#the-vps-rollout)).
- `.github/workflows/deploy-state.yml`: runs it on `main` after each CI, private lane, reconcile, Infra apply and Infra
  auto apply run, every six hours and on demand; on any other branch it only reads and prints.
- Home's 发布 tab reads the branch (`desired.json` beside `releases.json`) and shows each unit's desired commit next to
  the one it runs ([Home design §4.4](../../dashboard/docs/design.md#44-production-ledger-for-发布)).

## What the branch holds

| File | What |
| --- | --- |
| `releases.json` | Per release unit (each Worker release unit of the app manifests, `platform`, `codex-gateway`, `kv-store`): the source commit of its newest verified receipt (task `deploy:<unit>`, environment `production`), when it was verified, the run that verified it, and the Worker versions or the VPS release and image digests it verified; `unverified` when a newer receipt has no success status yet. `private`: the parent commit the newest settled run of the [private lane](../../docs/ci-cd.md#private-lane) worked on (its job `Private lane source <commit>`; the lane released every private change up to it, or found none), when it settled and its run; `unverified` (with `run_id`) for a newer lane run still running, deferred behind the private release lock or failed. Without a settled run among the lane's 6 newest that did not skip, the newest successful private release record stands in |
| `history.json` | The releases of the last 15 days, by the `main` commit they were built from, newest first: when the commit was merged (`merged_at`) and when `main`'s CI finished it (`checked_at`), when each unit's release was verified (`units`) and, for one that failed first, at which attempt (`attempts`). `history.py` adds each release `releases.json` newly names and keeps the file's older ones; a private sub-unit goes by its opaque id. A release replaced before the next record is missing. Home's 发布 page draws its timeline from it |
| `checks.json` | `main`'s newest CI run that succeeded or failed with each release unit's deploy job conclusion in it (`skipped`: that run did not release it; empty since CI releases nothing, and `desired.json` holds each unit's convergence), a newer CI run on `main` still running, the newest reconcile whose `Require resolved infrastructure drift` job decided after a comparison (a run whose comparison passed over a newer `main` found under its lock compared nothing and is passed over) (its `infrastructure` result, and as `comparison` whether the comparison job itself completed: a failed comparison reached no verdict), the newest successful Infra apply and the newest Infra auto apply run that succeeded or failed |
| `variables.json` | Each variable of `config/github-variables.toml`: its live value (only a SHA-256 for a key) and `match` or `drift` |
| `README.md` | What the branch is |
| `desired.json` | Written by Deploy, not by this job ([Desired state](#desired-state)); each record carries it over unchanged |
| `rollout.json` | Written by Deploy, not by this job ([The VPS rollout](#the-vps-rollout)); each record carries it over unchanged |

The branch's tree is replaced by each record (apart from `desired.json` and `rollout.json`, which the other writer owns), and a record that changes nothing commits nothing, so its history
is the history of what ran. Each commit names the `main` commit that recorded it (trailer `Deploy-State-Source`).
Nothing reads the time of a run from the branch; the timestamps in it are the receipts' and runs' own.

## Variables

`config/github-variables.toml` declares every Actions variable a workflow reads and the value production should have.
The workflow passes each live value to the job by name (`DEPLOY_STATE_VAR_<NAME>`; GitHub offers no other way, and
`toJSON(vars)` is not allowed), and a value that differs fails the run with `DEPLOY_STATE_VARIABLE_DRIFT <NAME>`, after
recording it. Change a switch in the file in the same change as on GitHub. `.github/scripts/test_deploy_state_workflow.py`
holds the file, the workflow and every workflow's `vars.<NAME>` reads to the same names, and the fresh-account defaults
of `tools/cloud-bootstrap/github_config.py` to the same scopes.

## Loops and writes

The commit goes through the Git Data API with the workflow's own token (`contents: write` on that job only). GitHub
starts no workflow for a push made with that token, so a record never starts CI or itself. Nothing else writes the
branch, and `main` never changes: its protection requires a green `CI gate` for every commit, which a record could not
have without running CI.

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

- **The hand-written half** is `config/deploy.toml` on `main`: `controller` and the `[[hold]]` list. With `on`, Deploy
  releases every unit that does not run what it should; `shadow` only records, which pauses every release (CI has no
  release jobs). A hold keeps one unit where production runs it until `until`, at most 30 days ahead; an expired hold is
  ignored and logged `DEPLOY_HOLD_EXPIRED <unit>`. A hold on Home (the private lane also releases it) fails the record
  (`DEPLOY_HOLD_UNIT_UNCONTROLLED`), and
  so does a rollback `source` while the controller is on (`DEPLOY_HOLD_ROLLBACK_UNSUPPORTED`: releases are forward only).
  An unknown unit, a bad field or a longer hold fails it too.
- **The folded half** comes from `main`'s green CI push runs. Each uploads its plan (`bazel-plan-<tree>`, kept 7 days),
  and its base is the previous green run's commit, so the plans chain. Deploy replays each plan's release selection with
  CI's own functions (`tools/bazel/ci/releases.py`: the changed units, the shared recipe's canary, `Release-All`, and the
  recipe's other users, recorded as `check`) and sets each released unit to that run's commit. Runs are folded oldest
  first, at most 20 per record. GitHub's run list filtered by status can lag half an hour and more behind a run, so
  the 10 newest runs are read unfiltered too and kept when they succeeded; every other run list here, the release
  checks' (`control.py`, `private_lane.py`) and Deploy's two in-flight checks (Website, private lane) is read unfiltered
  and picked by its runs' own status or conclusion. A run not after the folded commit is skipped; a plan whose base is not the folded commit
  or one of its ancestors leaves a gap, and every unit is then set to that run's commit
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
  extension). Units are the receipts' units: each Worker release unit, `platform` for both the Newsletter and platform
  images, `codex-gateway`, `kv-store` and `website`, and `private`.
- **The private application** (`private`) should run the newest folded green commit: the private lane releases from
  main's newest green commit, whatever changed. Its entry also names the private commit that commit's tree pins
  (`gitlink`, read once per green commit). It runs the commit the lane last settled (`releases.json`), so it is `due`
  from a new green commit until the lane has settled it, usually within minutes. Pause-only opaque per-application
  holds (`unit = "private:<16hex>"`, generated locally via the private obfuscation helper) may be listed in
  `config/deploy.toml` and are enforced during convergence; rollback `source` holds remain unsupported. The newest
  verified `environment=private` receipt may also carry salted `private_units` (per-unit commit, deferral/hold reason,
  and attribution) and `private_workflows` (scheduled private workflow status) keyed by 16-hex HMAC identifiers, which
  Home unblinds via `PRIVATE_CATALOG`. Plaintext per-application records stay in the private repository's own
  `deploy-state` branch ([Admit, release and Home](../../docs/ci-cd.md#admit-release-and-home)).
- **The VPS images.** Each VPS unit's entry also names the image digests its commit should run (`images`, by service:
  `newsletter` and `platform` for `platform`, `codex-gateway`, `kv-store`). CI publishes each image as
  `ghcr.io/ziyixi/todofy-<service>:service-<commit>` with build provenance. The record reads the tag's manifest and
  digest from the registry (anonymously: the packages are public; `DEPLOY_IMAGE_MISSING`, `DEPLOY_IMAGE_UNREADABLE`),
  refuses the bootstrap bundle's image, which shares the platform package and that provenance (one uncompressed tar
  layer, which no service image has), and checks with `gh attestation verify` that the provenance names this
  repository's `ci.yml` on `main` at that commit (both `DEPLOY_IMAGE_UNVERIFIED`), then pins
  `ghcr.io/ziyixi/todofy-<service>@sha256:…`. A pinned entry keeps its digests
  until its commit (or `after`) changes; a failed lookup logs `<code> <unit> service=<service> source=<commit>` and is
  tried again by the next record.
- **The releases** (`release_plan`, written with `--github-output`): for each unit that is `due` or `unknown`,
  `<unit>_deploy=true` and `<unit>_source` (the desired commit).
  - A Worker also gets `<unit>_run`, the run that kept the Worker archive CI built for that commit's tree (a `main` run
    first, else the green branch run `main` reused). Deploy's job for the unit calls the shared release recipe with
    `forward_only` and `require_ci_success`, after the units it binds and the VPS releases of `ci_jobs.VPS_WAITS`.
  - A VPS unit gets `<service>_image` for each of its pinned digests (`DEPLOY_IMAGE_UNPINNED <unit>` releases nothing
    while they are missing), and `platform` also `platform_gitlink`, the private commit its source pins, for the
    observer access and tunnel secret that precede it. Deploy signs the release and puts it on `rollout.json`
    ([The VPS rollout](#the-vps-rollout)), then runs `deploy-vps` from the workflow's `main` revision with the
    recorded `<unit>_source` as `source-sha` and the pinned digests, one VPS release at a time. `codex-gateway` and
    `kv-store` are on no ledger: their jobs hand the release to Flux ([flux-release](../flux-release/README.md)).
    While `VPS_DEPLOY_ENABLED` (for `kv-store` also
    `KV_STORE_DEPLOY_ENABLED`) is not `true`, the record prints `DEPLOY_VPS_DISABLED <unit>` and releases nothing there.
  - The website gets only the flag: Deploy asks for a Website release unless one is queued or running.
  - The private application gets only the flag too: Deploy starts the private lane on `main` (job `Start the private
    lane`, after this run's own private release lock users) unless a lane run is queued or running there
    (`PRIVATE_LANE_IN_FLIGHT runs=<n>`, then `PRIVATE_LANE_STARTED`). A lane run that failed counts like a failed
    release job: `failures` takes the newest failed lane run of the desired commit (once per run), and the same backoff
    applies.
  A skipped release stays `due` and the next record tries again. A failed one (its job failed or timed out; the
  Workers went back, [Rollback](../../docs/ci-cd.md#rollback)) waits: a run that releases writes its id as `run`, and
  the next record reads that run's release jobs (`state.deploy_jobs`) into `failures` (per unit the desired commit,
  how many runs failed it, when the last one started and its id). While the unit is still due to run that commit it is
  `failed` (with `failures`, `failed_at`, `retry_at`) until 1, 2, 4 … hours after that start, at most a day (less 10
  minutes, so the hourly run retries), releases nothing and fails the Deploy run (`Fail while a release waits after its
  failure`); then it is due again (`DEPLOY_RELEASE_RETRY`). A newer desired commit or a successful release ends it.
  Until then its output is `<unit>_deploy=failed`, not `false`, so the units whose Deploy jobs wait for it stay `due`
  and are not released ahead of it, while every other unit goes on; a hold on the failed unit lets them go.
  An archive older than 7 days is gone:
  `DEPLOY_ARTIFACT_MISSING <unit>`, and the unit waits for its next change or a CI dispatch. Home also needs
  `dashboard_gitlink` (the private commit its source pins): while that is not released (`private_source.py pending`,
  failing closed), Deploy leaves Home to the private lane, which releases the private application and then Home.

Output: `DEPLOY_DESIRED controller=… green=<commit> folded=<n> units=<n> due=<n> held=<n> unknown=<n> failed=<n>`, a
`DEPLOY_DESIRED_DUE <unit> desired=<commit> observed=<commit>` per lagging unit, `DEPLOY_RELEASE_FAILED <unit>
source=… failures=<n> retry_at=… run=<id>` or `DEPLOY_RELEASE_RETRY <unit> source=… failures=<n>` per failed release, `DEPLOY_DESIRED_INITIALIZED`,
`DEPLOY_DESIRED_SKIPPED` and `DEPLOY_DESIRED_CHAIN_RESET run=<id>` when they happen, `DEPLOY_RELEASE <unit> source=…
run=…` per release this run makes, then `DEPLOY_DESIRED_PUBLISHED <commit>` or `DEPLOY_DESIRED_UNCHANGED`; a failure
prints `DEPLOY_DESIRED_ERROR <code>` and publishes nothing (exit 2).

```sh
GITHUB_REPOSITORY=ziyixi/todofy GITHUB_TOKEN=$(gh auth token) GH_TOKEN=$(gh auth token) \
  PYTHONPATH=tools/cloud-release:tools/bazel/ci python3 tools/deploy-state/desired.py
```

reads and prints the next record without writing it.

## The VPS rollout

`rollout.json` holds, per VPS unit the daemon releases (`runtime`, the paired Newsletter engine and Platform runtime),
the newest release Deploy authorized: its identity (the UUID tools/vps-release gives the source commit),
`source_sha`, `targets` (workload key to image digest), `issued_at`, the Deploy `run`, and `mac`. The VPS release daemon
reads the file while it has no unfinished release (every `[rollout] poll_seconds` of `platform/intent.toml`) and creates
each release it has not seen ([Convergence](../../platform/src/personal_cloud/deployment/README.md#convergence)), so it
converges to the ledger even when Deploy's own call cannot reach it.

- **Why a MAC.** This branch is public and any workflow run of the repository can write it, so the file alone proves
  nothing. `mac` is HMAC-SHA256, under a key derived from `PLATFORM_DEPLOY_TOKEN` (the credential the daemon already
  holds), over the format, the unit and the entry's canonical JSON. The daemon leaves out every entry whose MAC does not
  check (`rollout.py` and `platform/src/personal_cloud/deployment/rollout.py` test the same vector), so only a run that
  holds that credential, main's Deploy in the `production` environment, authorizes a VPS release.
- **Who writes it.** Deploy's `vps-authorize` job (production environment, the credential and read access only) signs
  each VPS unit the record releases, after checking that main's CI passed at its source (`require_green_ci`) and that
  no newer verified release superseded it (`forward_source`, `ROLLOUT_SUPERSEDED <unit>`), with its images pinned to the
  profile's repositories. Each `<unit>-rollout` job (`contents: write`, no secret) then writes its entry, once the units
  it waits for have released; it keeps an entry issued later and every other file, and merges with a concurrent commit.
  `<unit>-deploy` runs after it and asks the daemon for the same release.
- **What it cannot do.** An old entry written back changes nothing: the daemon's store keeps every release it accepted
  and creates an identity once. The daemon creates only the fixed workload sets and images by digest from the
  profile's repositories, as `CreateRelease` does.

Output: `ROLLOUT_AUTHORIZED <unit> source=… release=…`, `ROLLOUT_SUPERSEDED <unit> source=…`, `ROLLOUT_PUBLISHED
<commit>` or `ROLLOUT_UNCHANGED`, and `ROLLOUT_ERROR <code>` (exit 2, nothing signed or written).

## The host intent

Deploy's `VPS host converge` job (deploy.yml `host-converge`, after the VPS releases of a run that released the
platform unit) starts with `host_input.py --source <platform_source>`: it finds the `vps-host-intent-<commit>` artifact
that main's CI signed for the released commit (vps-host.yml's intent job; the newest green push or dispatch run at that
commit that still holds it, 30 days) and checks it again before the daemon gets it. The intent must be canonical
(`bundle_tar.intent` renders the same bytes), name that commit and this repository's ID, and the token's audience must
be the intent's; the tag `vps-bundle-<commit>` of the public platform package, read anonymously, must be the bundle's
shape with exactly the intent's layer digest and size, and that manifest digest must carry main's CI build provenance
for the commit (`gh attestation verify`, as for the service images). It writes `intent.json` and `token` and
`found=true`, or `found=false` with one code: a notice `HOST_INTENT_NOT_FOUND` (the commit's CI signed nothing), a
warning for every other. It always exits 0; the rest of the job is
[tools/vps-release](../vps-release/README.md#host-converge).

`Private administration` (`private-admin.yml` `operation=host-arm`) calls the same tool with
`host_input.py --latest-bundle --head <source> --github-output <file>`: it scans `main`'s newest green CI runs at or
behind `<source>` for the latest unexpired `vps-host-intent-<commit>` artifact, runs the same intent, token, bundle
shape, and `gh attestation verify` checks, and outputs the digest-pinned `image`, `source`, and `sequence` (failing
closed with exit 1 when none is found or verified) for the cluster administration `host-arm` Job.
