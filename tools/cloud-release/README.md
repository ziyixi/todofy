# Verified Worker releases

`control.py` selects a source revision, checks the committed configuration against Cloudflare,
and records a successful release after the deployed version and routes pass verification.
Deploy, the Private lane's Home release and drift repair use the same
[Worker release workflow](../../.github/workflows/worker-release.yml).
The static website keeps its own content registry and release workflow.

## The shared recipe facade

`//tools/cloud-release:worker_recipe` (tag `recipe:worker`) holds the recipe every Worker release runs: the workflow,
the setup-bazel and setup-workspace actions, `assets-session-retry.sh`, this package's release code (`release.py`) and
rollback (`worker_rollback.py`), the Access probe, cf-guard's CLI and the shared `worker-deploy` and `worker-secrets`
helpers. No Worker release facade depends on it; each names it with `recipe-user:worker`, and Newsletter console is its
`recipe-canary:worker`. An app's own deploy wrapper and check stay in its own facade, and a test that loads a deploy
wrapper lists the shared helper as data instead of the wrapper depending on it.

When a `main` push changes the recipe, only the canary is really released, and CI calls this workflow with
`check_only` for the other users that are not releasing (`Recipe check (<app>)`): `prepare`, the source checkout and
`preflight` run, so this commit's `control.py` compares each user's committed configuration with Cloudflare, and
nothing is downloaded, deployed or recorded. Deploy releases from that run only once those checks passed. An app
without a verified release has nothing live to compare and passes as `unreleased`. Apart from errors, it fails only on a
manual reason or, for Model Router, on a missing owner connection (the read-only check every Model Router release
runs): it passes when the configuration differs in a way a release would update, and it runs none of the shared deploy
and secret helpers, `release.py`, cf-guard, the Access probe or `assets-session-retry.sh`.
A commit trailer `Release-All: true` releases every Worker instead; a recipe change that alters what other Workers
deploy, or touches a path the canary does not run, needs it in the commit that lands on `main`.
[CI/CD](../../docs/ci-cd.md#what-runs) has the full rule and examples of those paths.

## What a release runs

No app has release code of its own. [`release.py`](release.py) runs the same steps for each, and
[`release_unit.py`](release_unit.py) reads what differs from the app's files in the selected source:

| Step | What it does | What it reads |
| --- | --- | --- |
| `plan` | The environment's URL, host and account, and the pnpm workspaces to install | `wrangler.toml`, `worker/package.json` |
| `secrets` | Each Worker's wrapper writes its secrets file, all of them before the first change | The wrapper's `// deploy-vars-inputs secrets:` lines, `tools/cloud-config/secrets/<worker>.json` |
| `deploy` | A dry run and [cf-guard](../cf-guard/README.md) for every Worker; then, a bound Worker before the one that binds it: D1 migrations, the note for a rollback, `wrangler deploy`, the deletion of its retired secrets, and the read-back (one version at 100 % built from this source, read again after 5, 10, 15, 30 and 30 s, and no pending migration) | `wrangler.toml` (D1, static assets, bindings), the wrapper's `exec` inputs |
| `check` | Access answers every declared path with its login page, then the app's own check | `[workers.release] access_paths` (`/` when Access guards the whole host), `deploy/check.sh` or `deploy/check.mjs` |

An app that needs more says so in `app.toml`:

```toml
[[workers]]
config = "links/wrangler.toml"
[workers.release]
access_paths = ["/_", "/_/"]                  # what Access must guard, when it is not the whole host
remove_hosts = ["old.example.com"]            # hostnames this release may detach (cf-guard)
take_hosts = ["worker:moved.example.com"]     # or take from another Worker, route or DNS record
```

Its check is a script beside `wrangler.toml` that gets the Worker's `[vars]` and no secret. Each command gets only the
credentials it needs: a wrapper the secrets it names, wrangler and cf-guard the deploy token, a check none.
A new GitHub secret needs a line in the wrapper and in `config/github-secrets.toml`; `catalog.py` then passes it.

A deploy keeps the secrets it does not name. A change that gives one up lists it for its Worker in `RETIRED_SECRETS`
(`control.py`): that Worker's next release deletes it from the Worker, by name and only there. A refused deletion is the
warning `RETIRED_SECRETS_KEPT` and is tried again by the release after it; until it is gone, Home reports the binding as
drift. The preflight prints `RETIRED_SECRETS_GONE` once the Worker holds the name no more, and the entry goes then.

## A Worker released outside the workflow

A private application's Worker is released by its own release script, never by this workflow (its name stays out of
public logs). [`worker_release.py`](worker_release.py) gives such a script the same three steps in one call,
`release(run, wrangler, bundle=, config=, secrets_file=, variables=)`: cf-guard on the built config, `wrangler deploy`
of the built bundle with secrets only from a 0600 file and each var (BUILD_SHA required) on the command line, and the
same read-back as a public release (exactly one version at 100 %, whose BUILD_SHA is this source, read again after 5,
10, 15, 30 and 30 s). It logs and fails with fixed codes only (`WORKER_*`). `release.py` uses that read-back, so the
file is part of the recipe facade.

## Release sequence

The workflow holds the app's `*-production` concurrency group throughout these steps:

1. `prepare` accepts the caller's full source SHA. Deploy and the Private lane pass `--forward`, since the desired
   commit may be older than the run's own: it must be on `main`, and when the app already runs a newer commit the
   release is `superseded` and changes nothing. For repair, `prepare` selects the app's latest verified GitHub
   Deployment; a supplied SHA must equal that record's SHA.
   `--expected-main-sha` (reconcile only) additionally checks that the reviewed main revision has not changed. When
   it has, a repair or check compares nothing: `prepare` answers `superseded=true` (`reconcile_superseded`) and every
   step that compares, builds, deploys or records skips (the source checkout and its tree read still run). A
   `--record-only` receipt completion, or a `main` answer that is not a full commit SHA, still fails with
   `RECONCILE_MAIN_CHANGED`.
   `--require-ci-success` (the workflow's `require_ci_success`, set by Deploy and the Private lane) additionally
   requires the newest completed `main` push or dispatch run of CI at the source to have succeeded
   (`RELEASE_CI_NOT_GREEN`). GitHub's listing of the commit's runs can lag behind the end of a run, so `main`'s newest
   runs are read beside it. A run that failed is refused at once; while neither listing has a completed run, both are
   read again for about a minute before the release is refused.
2. Check out `source_sha` under `.release-source`. Build code, dependencies, Wrangler configs,
   generated resource inventory, and secret declarations come from that checkout (each Worker's
   `tools/cloud-config/secrets/<worker>.json`). A missing manifest stops a release, check or repair with
   `WORKER_SECRETS_UNDECLARED`.
3. `preflight` reads Cloudflare and reports `clean`, `repairable`, or `manual_required` using
   binding names and fixed reason codes. It compares public variables, service targets,
   schedules, exposure, routes, D1/R2 identity, and recorded Durable Object namespace IDs.
   A release or repair that would change something then waits where `config/deploy.toml` gives the app busy times
   ([`busy_times.py`](busy_times.py), [CI/CD](../../docs/ci-cd.md#busy-times)): `preflight` answers `required=false` and
   `busy_until`, unless `--through-busy-times` is set.
4. On a normal release with `required=true`, `placeholders` gives each Worker this release's service bindings name
   that the account does not have yet a placeholder ([`placeholders.py`](placeholders.py)): one module that exports
   the bound entrypoints and answers 503, which the bound Worker's own release replaces. Cloudflare refuses a binding to
   a missing Worker, so this is what lets a fresh account release in any job order and through binding cycles
   ([rebuild plan](../../docs/rebuild.md#rebuild-plan)). It never touches a Worker the account has, never stands in
   for a Durable Object host, and logs counts only. On an account that has every bound Worker it is one list request.
   `preflight` takes a Worker that has none of its bindings for such a stand-in: the release is its first one and
   brings its secrets, whose absence otherwise needs manual recovery.
5. When `required=true`, download and verify the compiled archive from the run the caller names (`artifact_run_id`:
   the CI run that built it, [CI/CD](../../docs/ci-cd.md#checked-artifacts), or the Private lane's own for Home); a
   repair rebuilds its recorded source with Bazel. A Worker archive is named by the code tree it was built from
   (`worker-<app>-<tree>`, the tree of `.release-source`). `artifact.py stage` requires its manifest to name the app,
   the archive's checksum and that tree, so an archive built from another commit with the same tree is the same
   release; the building commit stays in the manifest as `source_sha` provenance. The archives leave out the README.md
   that Wrangler dates in its outdir (`wrangler_release_outdir` in `tools/bazel/cloudflare.bzl`), so commits with one
   tree build byte-identical archives. A repair of a source that predates
   tree identities rebuilds with that source's own `artifact.py`, whose manifest names the exact release SHA instead.
   CI builds every selected Worker's archive with `artifact.py build-all` in one Bazel invocation; a repair and the
   private lane's Home archive run the source's own one-app `artifact.py build`, so that command line stays the same.
   Stage the compiled Worker/UI without a publisher build and run `release.py`
   ([what a release runs](#what-a-release-runs)). The deploy wrappers
   use `BUILD_SOURCE_SHA` for build identity; a repair can therefore build an older app revision
   while the workflow runs from a newer main revision. A Worker this workflow releases with static
   assets deploys through `assets-session-retry.sh`: Cloudflare sometimes fails to open the asset
   upload session (HTTP 500, code 10013) before anything is uploaded, and wrangler does not retry
   that request, so the helper repeats the identical deploy after 60 s and 180 s on exactly that
   error. Any other failure fails the step at once. The website's own release does not use it.
6. `record` reads the provider again, verifies the exact build SHA (and, for a Worker that declares
   `BUILD_TREE`, the selected source's code tree), configuration, routes, and persistent resource
   identities, then writes a GitHub Deployment and a `success` status. For a few seconds after a deploy Cloudflare can
   still answer with the version it served before, or answer a read of the Worker, its routes or its D1 and R2
   resources with 404, so a Worker that does not match, or a 404, is read again after 5, 10, 15, 30 and 30 s
   (`cloudflare.READBACK_WAITS`) before `WORKER_CONFIGURATION_NOT_VERIFIED` or `PROVIDER_HTTP_404`. GitHub GET reads
   likewise retry 5xx/transport errors (`api.READ_AGAIN_SECONDS`), and `/actions/runs/<id>/jobs` additionally retries
   transient 404s (`api.ACTIONS_JOBS_404_SECONDS`, for newly completed runs while GitHub's jobs index catches up) while
   every other 404 remains an immediate answer. Home's evidence
   also names the private commit its registration came from (`private_sha`, from `RELEASE_PRIVATE_SOURCE`, else
   `RELEASE_PRIVATE_SOURCE_INVALID`); completing a saved receipt copies the value it recorded.
7. When a step after a deploy fails (a check, `record`, a later Worker's deploy), the last step runs
   [`worker_rollback.py`](worker_rollback.py): each Worker the release noted just before its deploy
   (the version it served at 100% and whether a D1 migration was just applied) goes back to
   that version, the last deployed first, and is read until the version serves. A migrated database, no single previous
   version, a previous version that would end a stop the owner's GitHub variable sets (its switches are read with
   `wrangler versions view` and ordered in `SWITCHES`) or a refused rollback keeps that Worker and those deployed
   before it on the new version ([CI/CD](../../docs/ci-cd.md#rollback)). The job stays failed and records nothing.

`prepare` appends `source_sha` to `GITHUB_OUTPUT` and `BUILD_SOURCE_SHA` to `GITHUB_ENV`. For Home it also appends
`private_sha`: the private commit a repaired or completed receipt recorded, empty for a normal release (which reads
the newest released private source) and for a receipt from before that field (the release reads the source's gitlink).
`preflight` appends `required=true|false` to `GITHUB_OUTPUT`. GitHub makes the environment output
available to subsequent steps. `--check-only` always returns `required=false`, so the workflow
skips builds, migrations, deployments, and success records. Local temporary-file cleanup may run.

These are the commands used in separate Actions steps; `RELEASE_SOURCE` in the last two steps
is the first step's selected output:

```sh
python3 tools/cloud-release/control.py prepare --app watch --source-sha "$GITHUB_SHA"
python3 tools/cloud-release/control.py preflight --app watch \
  --source-sha "$RELEASE_SOURCE" --source-root .release-source
python3 tools/cloud-release/control.py placeholders --app watch \
  --source-sha "$RELEASE_SOURCE" --source-root .release-source
python3 tools/cloud-release/release.py plan --app watch --source-root .release-source
# With the wrapper's secrets in the environment, then with the deploy token:
python3 tools/cloud-release/release.py secrets --app watch --source-root .release-source
python3 tools/cloud-release/release.py deploy --app watch --source-root .release-source
python3 tools/cloud-release/release.py check --app watch --source-root .release-source
python3 tools/cloud-release/control.py record --app watch \
  --source-sha "$RELEASE_SOURCE" --source-root .release-source
```

For a repair, pass `--repair` to both `prepare` and `preflight`. For observation only, additionally
pass `--check-only` to `preflight`. Use the workflow to execute the full sequence.

## Inputs and recovery limits

The CLI runs only on `refs/heads/main`. It uses the runner's `GITHUB_REPOSITORY`, `GITHUB_SHA`,
`GITHUB_RUN_ID`, `GITHUB_OUTPUT`, and `GITHUB_ENV`. `GH_TOKEN` authorizes GitHub requests;
`CLOUDFLARE_API_TOKEN` (the production `CF_DEPLOY_TOKEN`) authorizes provider reads during preflight and
recording, and a placeholder's upload. Deployment steps use their existing app-specific credentials. Tokens are
environment inputs, never CLI arguments.
The current owner pause and maintenance switches remain authoritative during repair.
Normal releases apply the owner's GitHub operational variables. Home's passkey registration window is compared as its
deploy wrapper sends it: unset, empty or an instant already past is `closed`. When changing a live switch manually,
update its GitHub variable as documented in the app's runbook; check/repair stops on a mismatch.

`config/cloud.toml` and `config/resources.toml` identify the environment. An old source checkout
cannot repair a different repository, zone, Access issuer, Cloudflare account, or zone ID.
Repair also requires the recorded Wrangler configuration hashes and persistent resource identities
to match. A missing D1 database, R2 bucket, or recorded DO namespace stops the release.
A repair also stops (`D1_AHEAD_OF_SOURCE`) when the Worker serves other code than the recorded source and its D1
database's newest applied migration is not in that source: a release that migrated it stayed live after a failed check,
and the recorded code may not read the new schema.
The helper does not restore data or recreate persistent resources.

Missing required secrets, undeclared bindings, changed binding types, changed operational switches,
stateful binding changes, route removal and hostname ownership conflicts require manual recovery.
During a normal release, the preflight accepts only the exact removals and typed transfers named for that Worker
in `[workers.release]`. Repairs and post-release checks grant no such exceptions. Removing the last name of a
category requires a manual change because Wrangler leaves an empty category untouched.
A binding the live version does not have yet is `BINDING_MISSING`, which the release adds; a missing secret that
the deploy step writes from its own inputs (`source: deploy` in `drift-desired.json` and outside the Worker's secret
manifest, such as Storage's derived `VPS_BACKUP_KEY`) is `DEPLOY_SECRET_MISSING`, which the release writes; only a live
binding that points at another D1 database, R2 bucket or Durable Object namespace is a stateful
binding change. A new bucket must still exist before the release that binds it.
Cloudflare returns secret names without their values; these checks cannot recover or verify a secret's
contents. Bootstrap validates complete secret maps separately. Existing releases can retain unreadable
manual secrets when no replacement map is supplied.

Service targets include the Worker name, entrypoint, and environment. If Cloudflare returns service
`props`, the helper compares them exactly; the version and settings APIs can omit this field, so its
absence does not prove an empty object or a configuration change. Configuration hashes record the
declared `props`, and the pinned Wrangler uploads them from the selected configuration. Provider
readback cannot verify their values when the API omits them. [Cloudflare's context documentation](https://developers.cloudflare.com/workers/runtime-apis/context/)
describes `props`, while the [version read schema](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/versions/methods/get/)
does not expose that field.

## GitHub records and public receipts

Worker records use `environment=production`, `task=deploy:<app>`, and payload format
`personal-cloud-release-v1`. They contain the verified source SHA, Worker version IDs,
configuration hashes, DO namespace IDs, and public D1/R2 identities. They contain no secret values,
mail, database contents, or private configuration. `record` prints a small receipt containing
`deployment_id`, `app`, `source_sha`, and `verified=true`.

Receipt failures log only the phase, provider, method and HTTP status. A lost connection or a 5xx response
can follow a committed write. The recorder checks GitHub for the exact app, source and payload. A unique match
resumes the existing deployment. Multiple matches or a rejected status stop the release. Only a missing record or
unconfirmed success permits a second POST at that stage. A 4xx refusal stops immediately. If a second status write
loses its answer, readback must confirm success. The evidence includes configuration hashes and resource identities.

To complete a pending receipt without uploading the application again, use the existing main-only reconciliation
workflow with operation `record`, `record_app` and `record_deployment_id`. Its receipt-only job retains the
production environment and app release lock. It requires the original source to be a current-main ancestor with
a successful main `CI gate`, then rechecks the live version, settings, routes and resources before adopting that
exact receipt. A changed version, mismatched proof or latest negative status is refused. An already successful
matching receipt is read-only. Artifact staging, migrations and deployment do not run; check-only never records.

`last_good` inspects the newest 100 app records and accepts the first record of this format whose
latest status is `success`, or `inactive` with an earlier `success` among its ten newest statuses. Latest
failure/error, unverified inactive and legacy records are skipped. This per-app evidence is separate from CI's
cumulative diff base: a documentation commit or a green CI run does not replace the last successfully deployed
revision. Missing verified evidence stops repair; it does not guess a source SHA.

A GitHub record is evidence from the verification performed during that release. It is not a live
health check or a data backup. Later drift must be checked against Cloudflare again. For the VPS,
`vps_record.py` records the receipt [flux-release](../flux-release/README.md) writes once the cluster runs a release: its
image digest, source SHA, release/request IDs, and ETag. The receipt does not prove restoration of application data.

## Verification

```sh
bazel test //tools/cloud-release:check //.github/scripts:check
```

The independent workflow tests read the real CI caller and reusable recipe separately, including
their permissions, source checkout, release locks, check-only guards, and probe-before-record order.
