# Deploy state

Desired state is `main`: the OpenTofu files under `infra/`, each Worker's `wrangler.toml`, `platform/intent.toml`, the
app manifests and `config/github-variables.toml`. Observed state is what production runs now. `deploy-state` writes the
observed state into the orphan branch `deploy-state` of this repository, so both sides are in git and a page or a check
can put them side by side ([CI/CD](../../docs/ci-cd.md#desired-and-observed-state)).

- `state.py`: the job. It reads GitHub's own records only, never Cloudflare or the VPS.
- `desired.py` and `.github/workflows/deploy.yml`: what production should run ([Desired state](#desired-state)).
- `.github/workflows/deploy-state.yml`: runs it on `main` after each CI, private lane, reconcile, Infra apply and Infra
  auto apply run, every six hours and on demand; on any other branch it only reads and prints.
- Home's 发布 tab reads the branch and puts it beside `main` ([Home design §4.4](../../dashboard/docs/design.md#44-production-ledger-for-发布)).

## What the branch holds

| File | What |
| --- | --- |
| `releases.json` | Per release unit (each Worker release unit of the app manifests, `platform`, `codex-gateway`, `kv-store`): the source commit of its newest verified receipt (task `deploy:<unit>`, environment `production`), when it was verified, the run that verified it, and the Worker versions or the VPS release and image digests it verified; `unverified` when a newer receipt has no success status yet. `private`: the private application's newest successful release commit, nothing more |
| `checks.json` | `main`'s newest CI run that succeeded or failed with each release unit's deploy job conclusion in it (`skipped`: that run did not release it), a newer CI run on `main` still running, the newest reconcile whose `Require resolved infrastructure drift` job decided after a comparison (a run whose comparison passed over a newer `main` found under its lock compared nothing and is passed over) (its `infrastructure` result, and as `comparison` whether the comparison job itself completed: a failed comparison reached no verdict), the newest successful Infra apply and the newest Infra auto apply run that succeeded or failed |
| `variables.json` | Each variable of `config/github-variables.toml`: its live value (only a SHA-256 for a key) and `match` or `drift` |
| `README.md` | What the branch is |
| `desired.json` | Written by Deploy, not by this job ([Desired state](#desired-state)); each record carries it over unchanged |

The branch's tree is replaced by each record (apart from `desired.json`, which the other writer owns), and a record that changes nothing commits nothing, so its history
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
  releases every controlled unit that does not run what it should; `shadow` only records, which pauses every
  controlled release (CI no longer has their jobs). A hold keeps one controlled unit where production runs it until
  `until`, at most 30 days ahead; an expired hold is ignored and logged `DEPLOY_HOLD_EXPIRED <unit>`. A hold on a unit
  CI still releases or on Home (the private lane also releases it) fails the record (`DEPLOY_HOLD_UNIT_UNCONTROLLED`), and
  so does a rollback `source` while the controller is on (`DEPLOY_HOLD_ROLLBACK_UNSUPPORTED`: releases are forward only).
  An unknown unit, a bad field or a longer hold fails it too.
- **The folded half** comes from `main`'s green CI push runs. Each uploads its plan (`bazel-plan-<tree>`, kept 7 days),
  and its base is the previous green run's commit, so the plans chain. Deploy replays each plan's release selection with
  CI's own functions (`tools/bazel/ci/releases.py`: the changed units, the shared recipe's canary, `Release-All`, and the
  recipe's other users, recorded as `check`) and sets each released unit to that run's commit. Runs are folded oldest
  first, at most 20 per record. A run not after the folded commit is skipped; a plan whose base is not the folded commit
  or one of its ancestors leaves a gap, and every unit is then set to that run's commit
  (`DEPLOY_DESIRED_CHAIN_RESET`), which can only make a unit look behind, never ahead. A plan that has expired or cannot
  be read stops the record. The first record (or one after a format change) starts from what runs, as of the newest
  green run.
- **Dispatches.** A green CI dispatch on `main` (`app=<name>`, `both`, `all`: after a deploy variable changed, or for a
  rebuild) names the Workers it built archives for (`worker-<unit>-<tree>` in that run). Each of them should then run the
  dispatch's commit (or the newer one it already should) from a release verified at or after the dispatch was created
  (`after`); `dispatch` keeps the newest dispatch run followed, and the first record takes the existing ones as history.
  `DEPLOY_DESIRED_DISPATCH run=<id> units=<n>` per dispatch followed.
- **The judgement** per unit (`convergence`): `converged` when its newest verified receipt is the desired commit or a
  newer one (GitHub's comparison) and, after a dispatch, verified at or after it; `due` otherwise, `held` under a hold
  it already meets, `unknown` with no verified receipt, `untracked` for what is published without a receipt (the browser
  extension). Units are the receipts' units: each Worker release unit, `platform` for both the Newsletter and platform
  images, `codex-gateway`, `kv-store` and `website`.
- **The releases** (`release_plan`, written with `--github-output`): for each controlled unit (every Worker but `ui`,
  Fleet, Model Router and the Newsletter console, which CI still releases, plus Home) that is `due` or `unknown`,
  `<unit>_deploy=true`, `<unit>_source` (the desired commit) and `<unit>_run`, the run that kept the Worker archive CI
  built for that commit's tree (a `main` run first, else the green branch run `main` reused). Deploy's job for the unit
  calls the shared release recipe with `forward_only` and `require_ci_success`, after the controlled units it binds;
  a failed or skipped release stays `due` and the next record tries again. An archive older than 7 days is gone:
  `DEPLOY_ARTIFACT_MISSING <unit>`, and the unit waits for its next change or a CI dispatch. Home also needs
  `dashboard_gitlink` (the private commit its source pins): while that is not released (`private_source.py pending`,
  failing closed), Deploy leaves Home to the private lane, which releases the private application and then Home.

Output: `DEPLOY_DESIRED controller=… green=<commit> folded=<n> units=<n> due=<n> held=<n> unknown=<n>`, a
`DEPLOY_DESIRED_DUE <unit> desired=<commit> observed=<commit>` per lagging unit, `DEPLOY_DESIRED_INITIALIZED`,
`DEPLOY_DESIRED_SKIPPED` and `DEPLOY_DESIRED_CHAIN_RESET run=<id>` when they happen, `DEPLOY_RELEASE <unit> source=…
run=…` per release this run makes, then `DEPLOY_DESIRED_PUBLISHED <commit>` or `DEPLOY_DESIRED_UNCHANGED`; a failure
prints `DEPLOY_DESIRED_ERROR <code>` and publishes nothing (exit 2).

```sh
GITHUB_REPOSITORY=ziyixi/todofy GITHUB_TOKEN=$(gh auth token) GH_TOKEN=$(gh auth token) \
  PYTHONPATH=tools/cloud-release:tools/bazel/ci python3 tools/deploy-state/desired.py
```

reads and prints the next record without writing it.
