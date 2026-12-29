# Cloudflare infrastructure

`infra/` owns the account resources that application Wrangler configurations do not own.
Start a new environment or adopt an existing one with [the rebuild runbook](../docs/rebuild.md).
Current resource identities are in `config/resources.toml`; application membership and hostnames come from
[the service catalog](../docs/service-catalog.md).

## Scope

| Resource | Owner |
| --- | --- |
| Owner Access apps and the two shared owner policies | `access.tf` |
| The apps' machine Access apps (Fleet's receipt, Recall, Storage, the entry for programs, book conversion, Router's inference) | `access.tf` |
| Personal MCP's two operations connections, the operations agent's service token and the unattended runner's | `access.tf` |
| The Tasks Mac app's service token, admitted on the Tasks owner app | `access.tf` |
| The owner agent's service token, admitted from its networks on every owner app but Personal MCP | `access.tf` |
| Selected GitHub and email-PIN identity providers (the apps here allow GitHub only) | `identity.tf` |
| Exact Mail Hero receiving-address rule | `mail-routing.tf`; enabled after its Worker exists |
| The cluster's Tunnel, its CNAMEs and the machine Access apps | `platform.tf` |
| D1 databases and private R2 buckets | `storage.tf`; existence and identities, not application data |
| Router request-body expiry | `storage.tf`; seven days in the request-body bucket. The backup bucket's lifecycle aborts unfinished uploads and expires the copies of the former layout (`daily/`, `manual/`); Router keeps its backups in code |
| Retired resource transitions | `retired.tf`, paired with the guard's explicit retirement list |

Wrangler owns Workers, their bindings, variables, secrets, schedules, domains and D1 schema migrations.
Each application owns its data and backup/retention logic. Other buckets do not inherit Router's expiry rules.
Home's and Storage's own backup buckets have no lifecycle rule: their retention lives in each application's code.
A bucket declared here ahead of the release that binds it is registered in `config/account-resources.toml` until that
release, so the account inventory does not report it as unregistered. So is a D1 database (`[[d1]]`), whose id exists
only after the apply: every later plan's summary prints it (`record in config/resources.toml [d1_databases] ...`), and
the change that records and binds it removes the entry.
The receiving subdomain's Email Routing setup and root mailbox DNS remain outside this directory.
A sign-in to an owner app lasts a week (`session` in its `app.toml`) and goes straight to GitHub, the only provider. It
lasts a day where a page hands out keys (`api`) and on Personal MCP's connections, which sign in through OAuth.
Unrelated Access apps, identity providers, tunnels, DNS and account settings are not adopted. Creation-time
collision checks read only the bounded inventories needed to refuse an existing name or hostname.

The Kubernetes hostname has its own machine Access application, with its own service token's non-identity policy
first; the deployment policy stays attached after it while the jobs that reach the Kubernetes API move to that token
(`K3S_ACCESS_CLIENT_ID`/`_SECRET`, the deployment token while those are empty). The runtime application lists only the
runtime host. The hostname's Tunnel route carries TCP to the API's in-cluster address with the Kubernetes application's audience
required; Kubernetes verifies the separate short-lived Actions identity. The Tunnel and DNS identities remain
unchanged. Introducing this hostname, or an application destination for it, checks bounded DNS, Worker-domain and
Access inventories before applying the saved plan (the two managed applications that may hold it are not conflicts).
The token's credentials leave only through the encrypted one-time handoff (`k3s-api-bootstrap`).

One Tunnel serves the cluster (`platform_services`, CNAME on `platform_services_host`, credentials exported via
`platform-services-bootstrap.hpke`): it runs as an in-cluster Deployment (`platform/k3s/platform/services-tunnel.yaml`) and routes
`/api/codex/v1/*` and `/api/newsletter/v1/*` directly to their in-cluster Services with the same
application audiences, and those applications list only the data-plane host. The runtime host (the Platform daemon's
status) and the Kubernetes API use the same Tunnel, each rule with its own application's audience. When
the cluster's connector is down, the owner's separate SSH connector is the way in.

The Tunnel's token is a Secret in the cluster that no release writes: the installer puts it on a new host. After it
was renewed at Cloudflare, run Private operations `k3s-sync-services-tunnel`, which reads the new token and writes the
Secret only when it differs; the connector takes it when its Pods next start. A replaced Tunnel cuts off that way to
the cluster as well, so then the Secret is written on the host.

The optional legacy Mail Hero backup Access app is frozen for existing accounts; new accounts omit it and use
Worker-native backups. Its historical machine policy and token are not managed here. Shared owner policies can
also serve applications outside the repository, so changing their identity rules needs explicit review.

Every managed resource has `prevent_destroy`. Replacing an Access app changes its AUD; replacing storage can lose
data and breaks bindings. Missing or changed persistent identities require recovery, not routine drift repair.
The structural [infra guard](../.github/scripts/infra_guard.py) restricts resource types and exact network/mail
addresses, forbids data sources and provisioners, and rejects undeclared file/configuration formats.

## Toolchain and checks

Bazel fixes OpenTofu at 1.13.14 (Actions reads the same pin from `.opentofu-version`) and uses Cloudflare provider 5.25.0 with the hashes in
[`.terraform.lock.hcl`](.terraform.lock.hcl). Change these pins deliberately and verify the resulting plan.
`identity.tf` ignores only the imported GitHub OAuth client secret because Cloudflare cannot return that value;
the rest of the managed configuration remains compared.

```sh
bazel build //infra:config
bazel test //infra:check
```

The check facade runs formatting, backend-free validation with the locked local provider mirror, scope guards,
state-driver tests and output/config comparisons. It needs no account, production credential or remote state.
`CI gate` selects these tests through the affected Bazel graph.

## Remote state

OpenTofu stores encrypted state in private R2 at `infra-state/production/terraform.tfstate`. State and saved plans
require the existing enforced encryption; raw plans and provider output must not be published. The driver emits
only resource addresses, action counts, safe errors and review fingerprints. Public inventories contain resource
identities, never owner identities or credentials.

All recurring state operations share the GitHub `infra-production` lock. The backend does not use an R2 lockfile.
An apply first copies and verifies the existing encrypted state, applies the reviewed saved plan, then requires a
clean verification plan. State copies do not back up D1/R2 application data; use each application's recovery guide.

The [bootstrap](../tools/cloud-bootstrap/README.md) handles the state bucket before backend initialization and
supports creation, adoption, extension and continuation after interruption. It exports provider-issued identities
and regenerates committed configuration. Do not restore the old hand-written import-block workflow.

## Drift report (CI)

[Personal cloud reconcile](../.github/workflows/personal-cloud-reconcile.yml) is the only drift report. Its
Infrastructure job plans current `main` after each Private lane run, which follows `main`'s green CI (so a pushed
`infra/` change is compared once its CI passes), after a green CI dispatch, daily and on a manual `check`. Its summary
shows the address table; for a plan it does not repair, it lists each address it leaves to a person with its fixed
reason code (the address as the table shows it), then ends with the Infra apply `expect` for that plan's actions and
addresses and the `gh workflow run` command that passes it (`expect` alone), or says that Infra apply would refuse it.
When `main` moves on while the job waits for the infrastructure lock, it compares nothing, says so in the summary and
succeeds; the reconcile after the newer `main`'s CI or the Private lane run that follows it compares infrastructure
instead. When nothing else in that run fails, Home counts it as a successful reconcile and clears an earlier failure
although it compared no infrastructure ([A newer main under the lock](../docs/ci-cd.md#a-newer-main-under-the-lock)).
These production checks are separate from account-free source tests.

| Result | Meaning | Next step |
| --- | --- | --- |
| No planned actions, matching outputs | Managed resources match the declared configuration | None |
| Planned in-place changes | Actual configuration differs | Routine repair, or Infra apply with the printed `expect` |
| Delete, replace or forget | A resource identity or declaration is being removed | Review the intended retirement or recovery |
| Output mismatch | An app names a different AUD, database or bucket | Correct the inventory/configuration before applying |
| Dependency or permission error | No trustworthy comparison completed | Resolve the reported prerequisite and repeat the same check |

Computed readback changes such as D1 `file_size` are informational. They do not by themselves constitute a planned
action or fail the drift check. A successful source test is not a current Cloudflare observation.

The same job then runs the fresh-account drill ([fresh_drill.py](../tools/cloud-bootstrap/fresh_drill.py)): the
committed HCL, rendered as a fresh bootstrap renders it, planned from empty state under the key
`fresh-drill/terraform.tfstate`, which nothing ever writes (the drill requires it absent before and after). Every
managed change must be a create: an import, a change to an existing object, an empty plan or a type outside the apply's
allowed types fails the step with a fixed code. It never applies and never checks name collisions, so it proves that a
new account's first bootstrap can plan, not that its names are free.

## Apply (P4)

There are three write paths for these resources, all on main and under the same infrastructure lock:

1. Routine reconcile repairs only the dedicated runtime/API CNAMEs, back to the Tunnel this state owns
   ([reconcile_policy.py](scripts/reconcile_policy.py)). The Tunnel's routes are left to the next path.
2. [Deploy](../.github/workflows/deploy.yml) treats `infra/` as its first unit (job `infra deploy`,
   [desired state](../tools/deploy-state/README.md#desired-state)): after main's CI, when `infra/` changed since the
   last apply, or on its next run after a reconcile found drift that the repair did not fix. It plans main's newest
   commit whose CI succeeded (never one behind the newest Infra apply dispatch) and applies the plan with every gate
   of Infra apply, its own counts and fingerprint as the expect, unless the plan deletes, replaces or forgets a
   resource or creates again an object that disappeared outside OpenTofu (it would come back empty): such a plan is
   held, nothing is written, and the reconcile keeps failing until a reviewed dispatch. The Workers of the same run
   release after it, so a new application finds what it binds; a failed apply holds back none of them and is tried
   again like a failed release, or as soon as a newer commit is green. Once it has the lock it asks again whether its
   commit is still the newest ([infra_newest.py](../tools/deploy-state/infra_newest.py)): after a later Deploy or an
   Infra apply from a newer commit it applies nothing. After an apply that changed something the reconcile runs again as a check; that check
   never starts another automatic apply. A merged change to `infra/` therefore reaches Cloudflare without a dispatch.
3. [Infra apply](../.github/workflows/infra-apply.yml) applies what the automatic path holds. Its `expect` input is the
   action counts and plan fingerprint that the reconcile's Infrastructure summary prints for the reviewed address
   table; it plans again and applies only a plan with the same actions on the same addresses. Attribute values and the
   source revision are not compared, so dispatch it (the summary's copy-ready command) only while `main` is still the
   summary's `Source`. Its destructive-confirmation input is only for an explicitly reviewed retirement, and the
   copy-ready command never carries it. Only it exports the handoffs below.

With `export_handoff`, Infra apply also writes each encrypted one-time handoff as an HPKE (`MLKEM768-X25519`) `.hpke`
artifact for the recipient public key in the `production` environment variable `VPS_BOOTSTRAP_CERT`. Such a dispatch
must also pass `export_recipient_sha256`, the fingerprint of the key the owner expects. The workflow passes the flag
itself (`INFRA_EXPORT_HANDOFF`) as well as the key, and the apply refuses before it backs up, plans or reads anything:
with `PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED` without a fingerprint, with `PLATFORM_EXPORT_RECIPIENT_MISSING` while
the variable is empty (a fresh rebuild does not set it; the owner does), and with `PLATFORM_EXPORT_RECIPIENT_MISMATCH`
for a key with another fingerprint. An export that was asked for is never skipped silently. The owner takes the
fingerprint from the key pair itself (`hpke-tool public` prints it), never from the variable it checks.
[tools/hpke-tool](../tools/hpke-tool/README.md) makes the key pair and decrypts an artifact with the private key kept
off disk. Only the owner dispatches an export; the fresh rebuild (`tools/cloud-bootstrap --mode fresh`) reads the
credentials from its own OpenTofu outputs and needs no handoff.

Private operations' `infra-apply` is a fourth, separate path: it writes only the private application's own
infrastructure, under that application's release lock and its own reviewed plan fingerprint.

A merged change is the review of what it declares: Access permissions, identity providers, receiving rules and new
resources apply automatically once its CI passes. Deletion, replacement, forgetting and the recreation of a vanished
object require a reviewed dispatch; unknown provider shapes still fail the gates. Neither the repair nor the automatic
apply creates empty storage in place of missing data. Owner pauses and operating
switches remain authoritative. Do not apply raw OpenTofu commands outside these workflows.

A failed apply may have changed some resources. Re-read the current plan before deciding the next action; do not
assume failure rolled it back. Reverting a resource configuration follows the same branch, review and apply flow.
State-only recovery restores the existing encrypted state copy under the same lock, then verifies a new plan;
application data restoration is independent.

## Outputs

[outputs.tf](outputs.tf) exposes public `access_aud`, `d1_database_ids` and `r2_bucket_names`; platform.tf adds the
public `codex_gateway_client_digest` (the SHA-256 of the machine token's client ID, never the ID). The state driver
prints each machine application's public `access_aud` and digest until `config/resources.toml` records them under
`access_audiences` and `access_client_digests`, and fails a plan whose digest differs from a recorded one: the Codex
gateway's image bakes the recorded values.
The state driver compares planned values with every production Wrangler configuration. Unknown identities are
accepted only for a resource no deployed configuration names yet. After creation, bootstrap records real identities
in `config/resources.toml` and regenerates configuration; resource IDs are not hand-copied into multiple files.
Sensitive outputs are private bootstrap inputs and never part of the public summary or inventory.

## Adding an app

1. Declare its service and owned resources through the catalog and HCL ([a new
   service](../docs/service-kit.md#a-new-service)). A Worker whose Durable Object namespace has no id yet is named in
   `FIRST_DEPLOY_PENDING` ([inventory.py](../tools/service-catalog/inventory.py)).
2. After the change reaches `main`, Deploy creates the resources and then releases the Worker. Until the Access
   application's audience is recorded, the app answers every owner request as unavailable.
3. In a second change, record what now exists in `config/resources.toml`: the apply's summary (and every later
   reconcile's) prints the new application's id and AUD (`record in config/resources.toml ...`), and the ids of the
   owner agent's policies after they were made anew. Record the namespace too, empty `FIRST_DEPLOY_PENDING` and run
   `tools/cloud-config/generate.py`.
4. Require the matching reconcile, resource-registration and provider-readback checks. An Access redirect alone does
   not prove the Worker's AUD or an authenticated business call works.

Personal MCP needs its [hosted OAuth redirects](../personal-mcp/docs/connection.md#setup-and-publication).
Newsletter's console needs its authenticated runtime path. Each application's runbook covers its requirements.
Personal MCP's two operations connections are separate whole-host applications on further hosts of the same Worker,
each with its own audience (`access_aud` keys `personal-mcp-ops` and `personal-mcp-ops-owner`). Their map in
`access.tf` is generated from `personal-mcp/app.toml`'s `[[access]]` rules of kind `connection`; the Worker's
`OPS_ACCESS_AUDIENCE` and `OPS_OWNER_ACCESS_AUDIENCE` hold the recorded audiences, which the outputs check compares
with `access_aud` as it does `ACCESS_AUDIENCE` (an empty one, before the exporter records it, names no application).
Both use the main connection's Claude and ChatGPT redirect allowlist. They share the GitHub owner policy.
Only the operations agent's connection also admits its service token.

## Retiring an app

1. Remove consumers and release jobs, regenerate the catalog, and declare each intended resource retirement in
   `retired.tf` and the guard. Keep application-scoped policy deletion at its original address so dependency ordering
   removes the application before its policy. Any removed Worker binding needs its exact release retirement entry.
2. After consumers deploy without the binding, remove the retired Worker through its authorized publication owner.
3. Review the resulting destructive plan, including storage/data consequences, and apply it through Infra apply.
4. Once provider readback and state confirm removal, delete the completed retirement declarations. Reconcile must
   report no unexpected Worker, namespace, database or route.

Use the current [rebuild verification](../docs/rebuild-verification.md) for the boundary between synthetic tests,
existing-environment acceptance and a clean-account/clean-VPS exercise.
