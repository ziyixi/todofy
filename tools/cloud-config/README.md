# Public cloud configuration

Edit `config/cloud.toml` for the public zone, repository, Access issuer, `workers_dev_subdomain`, Fleet hostname
and `vps.platform_runtime_host` / `vps.platform_services_host` / `vps.k3s_api_host`. The VPS section also declares its namespace, state directory, node alias and
expected system daemons. `config/resources.toml` records the account, zone and provider-issued resource IDs.
Neither file may hold credentials, owner emails, mailbox addresses, private node IPs or business data.

Use the repository Python 3.14 runtime for generation; it needs no account or network access:

```sh
python3.14 tools/cloud-config/generate.py
python3.14 tools/service-catalog/catalog.py
python3.14 tools/cloud-config/generate.py --check
bazel test //tools/cloud-config:check
```

Each app manifest's `workers.hosts` declares relative host labels. An empty label means the zone itself; an
empty list means the Worker has no Custom Domain. Generation applies these labels to the configured zone and
updates each application's existing sole production `wrangler.toml`. It also updates public URLs and hook
allowlists, Access issuer/AUD, account and D1 IDs, Fleet's node key, the Website canonical origin, and the
Newsletter/Platform images (`ghcr.io/<repository>-newsletter` and `ghcr.io/<repository>-platform`).
A Worker's further Access connection (an `[[access]]` rule of kind `connection`,
[service catalog](../../docs/service-catalog.md)) gets its host in `<NAME>_HOST` and its own recorded audience in
`<NAME>_ACCESS_AUDIENCE`, which stays empty until the exporter records it. A new app's Worker has no
`ACCESS_AUDIENCE` until the Infra apply that creates its Access application: the recorded audience of a Worker of
that name adds it as the last field of `[vars]`. Every recorded audience must be taken by a Worker's
`ACCESS_AUDIENCE`, a connection's audience or a baked consumer; any other fails generation.

Watch receives its own generated deployment module containing the zone and exact workers.dev suffix that its
URL policy must refuse. Runtime apps do not import this tool or one another. Stable protocol names, authentication
domain separation strings, historical fixtures and frozen event bytes keep their existing identity.

Generation also writes Home's private `resource-identities.ts`, `infra/platform-identity.tf` public DNS locals,
the existing `infra/ids.tf` inventory locals, Fleet's public repair links, and the public Worker secret manifests
(binding declarations used during deployment). Other configuration bytes
and comments remain unchanged. There is no second production Wrangler config, environment or keep-vars mode.
`--check` refuses stale files without writing. Validation names fields, never rejected values.

Before a fresh account has AUD/D1 IDs, `generate.bootstrap_infra_files(root)` returns only
`infra/access.tf`, `infra/platform-identity.tf`, and `infra/ids.tf` for the cloud bootstrap's private
OpenTofu copy. Its in-memory catalog derives domains and images from the profile and uses zero
account/AUD/D1 placeholders; it writes no Worker or business source files. Normal generation remains
strict and runs after bootstrap exports the real resource inventory, followed by the normal catalog
renderer. No bootstrap catalog is used for deployment.

The current VPS expects `k3s`, `ssh`, the existing SSH `cloudflared`, and `cloudflared_platform`. A fresh host
normally declares `["k3s", "ssh", "cloudflared_platform"]`, so it does not report an absent legacy SSH tunnel.
Only these four daemon aliases are accepted; k3s, SSH and the platform tunnel are required. The observer consumes
this list through its rendered configuration. `HOST_EPOCH` remains operator-managed; generation never resets
observer sequence or provider state.

## Public CI outputs

```sh
python3.14 tools/cloud-config/outputs.py
python3.14 tools/cloud-config/outputs.py --github-output "$GITHUB_OUTPUT"
```

These commands return `website_url` and `relay_url` derived from the same validated profile. They do not look
up or create a Cloudflare workers.dev subdomain. Bootstrap must first provision or verify the chosen subdomain.

## Worker secrets

Each app manifest lists its Worker's `personal_secrets`, `manual_secrets` and `optional_secrets`, containing binding
names only. `cloud_profile.worker_secret_specs(root)` returns the validated Worker-to-GitHub map with
`github_secret`, `required` and `optional` lists. The generator writes each Worker's entry to its own public
manifest, `tools/cloud-config/secrets/<worker>.json` (`worker_secret_manifests` in `generate.py`, kept out of
`cloud_profile.py` because the VPS release identity also reads that module), one Bazel target per file
(`//tools/cloud-config/secrets:<worker>`) that the Worker's deploy library depends on, so one Worker's
declarations are a release input of that Worker only (and of Home, whose bundled `drift-desired.json` names every
Worker's secrets; a Home change also reaches the Workers that borrow its identity). Only a Worker that runs a script
has a manifest: the assets-only website has no deploy wrapper and may declare no secret. `--check` also refuses a
manifest whose Worker is gone, and generation removes it. Bootstrap validates private values separately; no secret
values are written by this generator.

Every deploy wrapper reads only its own Worker's manifest: `worker-secrets.mjs` loads `secrets/<worker>.json` for a
plain Worker name (`[a-z][a-z0-9-]{0,63}`) and refuses any other name, and Todofy's `deploy_vars.py` reads its two.
`tools/cloud-release/control.py` reads the manifest from the release source, falling back to the shared
`worker-secrets.json` of a source older than the manifests (an app's last_good tree that reconcile still checks or
repairs); remove that fallback once every app has released after the change.

The existing app deploy wrappers accept `<APP>_WORKER_SECRETS` JSON, reject undeclared bindings, merge the
map with their validated personal inputs, and write an exclusive file with mode 0600. Personal inputs take
precedence. A supplied map must contain all required bindings after that merge.
`REQUIRE_COMPLETE_WORKER_SECRETS=true` requires a map for a first deployment or repair. Existing invocations
without a map and without that flag retain their previous behavior.

Todofy's core uses `TODOFY_CORE_WORKER_SECRETS`; its gateway uses `TODOFY_WORKER_SECRETS`. Home uses
`DASHBOARD_WORKER_SECRETS`, and the Website relay uses `WEBSITE_RELAY_WORKER_SECRETS`. The relay's
`website/relay/deploy/deploy-vars.mjs` wrapper has the same `check`, `secrets <path>` and `exec --` commands; an older
relay map may still hold the retired Notion inputs, which `worker-secrets.mjs` drops (`RETIRED`) and never uploads.
Wrappers use `BUILD_SOURCE_SHA` when supplied, otherwise `GITHUB_SHA`, and require a full lowercase 40-hex SHA.
Both the normal release and a repair can therefore report the exact source they built. A wrapper that also injects
`BUILD_TREE` (Tasks) reads only `BUILD_SOURCE_TREE`, the selected source's code tree that `worker-release.yml` exports,
and requires the same 40-hex form; the release's preflight and record check that binding against the source's tree.

`worker-deploy.mjs` is the deploy-vars core of every JavaScript wrapper (Todofy's is Python). A wrapper built on it
declares only what differs (the options listed in `worker-deploy.mjs`: its Worker secret entry, the vars it injects,
including one read at the deploy's time such as Home's passkey window, its owner or none, other personal inputs and
which are optional or cleared while unset (a previous key slot), derived secrets, owner-only secrets, how each committed AUD or D1 id gates a deploy, whether `exec` needs a checked
--secrets-file as Mail Hero's does, a bound on every secret, and warnings). It re-exports the core's functions
under its usual names, so CI, the app's tests and `drift_desired.py` still use the app's own `deploy/deploy-vars.mjs`.
This core and `worker-secrets.mjs` belong to the shared Worker release recipe (`//tools/cloud-release:worker_recipe`),
not to the wrappers' Bazel libraries: no wrapper library depends on them, and the tests that load a wrapper list them
as data. A change to either selects those tests and the recipe, so CI really releases only the recipe's canary and
runs every other Worker's check-only preflight before its deploys ([CI/CD](../../docs/ci-cd.md#what-runs)). Compiled
artifacts and real provider readback remain separate release gates.

What every app's wrapper and committed config are checked for the same way lives in `tests/`, beside the core's own
tests: `deploy-vars-cases.mjs` (the input marker, the build commit, the owner's secrets file, the committed-resource
guard, the refused commands, the command line end to end and owner-machine secrets) and `wrangler-config-cases.mjs`
(known top-level keys, observability, entry and assets, public vars, the development config and settings, and the
workerd compatibility date). Each app's `deploy/test/deploy-vars.test.mjs` and `wrangler-config.test.mjs` call the
cases with their own facts and keep the rest, so each app's check still proves its own wrapper and config. They are
test data only (`//tools/cloud-config/tests:app_cases`), never part of the release recipe.

A Worker whose owner is another Worker's declares `identity_from = "<worker>"` and only `ACCESS_OWNER` (and optional
`ACCESS_OWNER_ALIASES`). It has no map of its own: its spec names the source's map and `identity_from`, the deploy
validates that map against the source's declared names, which its own manifest carries as `source`, and takes only
those two keys from it (`worker-secrets.mjs`), under the source's
identity secrets as the source's own deploy merges them, so none of the source's other bindings can reach it; and
bootstrap never writes a map for it. The Newsletter console borrows Home's.

The optional Access application/policy maps and `managed_ids` remain an inventory for explicit infrastructure
adoption. `managed_ids` accepts only the fixed OpenTofu addresses declared in `MANAGED_ADDRESSES`, with nonzero
UUID or 32-hex provider IDs; a tunnel and its configuration may share one ID. Bootstrap exports these public
IDs after creation or adoption. Routine drift repair must keep this baseline unchanged. An absent optional legacy backup application renders
its inventory scalar as `null`; generation does not delete the remote application or change a frozen policy. This
tool does not update OpenTofu state, frozen/app-scoped policy references, identity providers, Tunnel state,
Email Routing, Worker secrets or historical data. Home D1 matches use `<database name>-db`; Durable Objects use
the existing logical resource IDs. A new DO remains `match: null` until its first deployment provides an ID.
See [the rebuild runbook](../../docs/rebuild.md) for bootstrap prerequisites and recovery boundaries.
