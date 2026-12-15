# Deploy state

Desired state is `main`: the OpenTofu files under `infra/`, each Worker's `wrangler.toml`, `platform/intent.toml`, the
app manifests and `config/github-variables.toml`. Observed state is what production runs now. `deploy-state` writes the
observed state into the orphan branch `deploy-state` of this repository, so both sides are in git and a page or a check
can put them side by side ([CI/CD](../../docs/ci-cd.md#desired-and-observed-state)).

- `state.py`: the job. It reads GitHub's own records only, never Cloudflare or the VPS.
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

The branch's whole tree is replaced by each record, and a record that changes nothing commits nothing, so its history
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
