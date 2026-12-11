# Home configuration and operations

Runtime behavior is in [design.md](design.md); configured quota references are in [limits.md](limits.md).
Production acceptance is recorded separately in the [handoff files](../../HANDOFF.md) and [dated verification](verification.md).

## 1. Sources and resources

`dashboard/wrangler.toml` is the production source: Worker `home`, its Custom Domain, static assets, SQLite
HomeState binding, named service bindings and half-hour cron. Production has no `[env.*]`, `keep_vars` or local
bypass. Home owns no D1 database; its one R2 bucket, `home-backups`, holds HomeState's daily backups
([backup and restore](backup.md)). Its state and receipts live in HomeState, instance `home-v1`.

Application bindings and public hosts must agree with each producer's manifest/configuration. The registry,
generated account inventory and drift-desired data are validated in the check graph. Resource changes use their
normal Wrangler/IaC publication path and exact ownership review; a failed observation is not repaired by creating
an empty replacement resource. See [resource registration](../../docs/dashboard-state.md#资源登记) and
[infrastructure](../../infra/README.md).

## 2. Authentication and publication inputs

Access protects the entire owner host. The Worker independently verifies the assertion with edge-auth, including
owner/alias matching, then checks exact Origin, the bounded custom header and JSON media type before mutation
bodies. `/health` bypasses only the Worker's check, not the host's Access application. No broad redirect or bypass
may substitute for that boundary.

Static issuer, audience, account, host and schedule values belong in Wrangler. The existing deployment wrapper
validates the operational canary switch, build identity and private inputs without printing values. Owner identity
and analytics access remain secrets; production credentials stay in publication jobs, outside build/test jobs.
The read-only analytics credential is sent only to the fixed Cloudflare endpoints used by usage, inventory and
drift observation. It is never a write credential or a page response.

The optional `GITHUB_ACTIONS_TOKEN` lets Home read GitHub Actions on `main` and the merges that touched CI or
infrastructure ([design §4.1](design.md#41-github-actions-on-main), [§4.2](design.md#42-ci-and-infrastructure-merges)).
It is a fine-grained token whose only repository is this one and whose only permission is Actions read (metadata read
comes with it; the repository is public, so its commits need no further permission); it is sent only with those GETs to
`api.github.com`. Put it in the GitHub environment secret `DASHBOARD_GITHUB_ACTIONS_TOKEN`, on its own like the analytics
token, so nobody rebuilds the `DASHBOARD_WORKER_SECRETS` map for it (the deploy still takes a value from the map, but
the scalar secret wins); the next Home release uploads it. Unset or empty, the deploy sends nothing and the Worker keeps
what it had, so deleting the GitHub secret does not remove the Worker's: revoke the token on GitHub instead. Without it
Home reads nothing, reports nothing and the brief's `infra_changes` is `not_configured`. Its expiry is the owner's: once
it expires the reads fail with 401 and `actions_unavailable` says so.

The optional `ALERT_MAIL_API_KEY` and `ALERT_MAIL_FROM` (GitHub environment secrets `DASHBOARD_ALERT_MAIL_API_KEY` and
`DASHBOARD_ALERT_MAIL_FROM`, both or neither) belonged to the fallback mail, retired on 2026-12-08
([design §5.6](design.md#56-fallback-mail)): Home reads neither and sends no mail. They stay declared only so a release
accepts the Worker's existing values.

The optional `PLATFORM_OPS_TOKEN`, `PLATFORM_OPS_ACCESS_CLIENT_ID` and `PLATFORM_OPS_ACCESS_CLIENT_SECRET` (manual Worker
secrets in the same map) let Home start the VPS applications' operations through the deployment daemon
([design §17](design.md#17-vps-operations)): the first is the daemon's operations bearer (the value in
`platform-settings`), the other two Home's service token for the operations path's Access application, from the
encrypted Infra handoff (`platform-ops-bootstrap`). They are sent only with those requests to the runtime host. Then
install Home's public key on the VPS: copy it from 应用 › 个人控制台 (VPS 运维签名) into `PLATFORM_OPS_PUBLIC_KEYS` in
`platform-settings` and the private bootstrap input, and restart `platform-runtime`
([the daemon's side](../../platform/src/personal_cloud/deployment/README.md#operations-channel)). Without the secrets
Home sends nothing; without the key installed the daemon refuses every request (`signature_invalid`).

`DASHBOARD_CANARY_ENABLED` must be explicitly valid for publication. Changing deployment inputs takes effect only
with that application's authorized release; already-running isolates do not read GitHub settings dynamically.
Shared owner-identity changes require checking the actual consumers through their release dependencies.

`DASHBOARD_PASSKEY_REGISTRATION_UNTIL` opens the passkey registration window ([passkeys](design.md#18-passkeys)):
`closed` (also when unset or empty), or the RFC 3339 UTC instant, in whole seconds, at which the window closes, at most
2 hours after the release that sends it. An instant already past sends `closed`; anything else fails the release. It
is a variable of the `production` environment (the bootstrap creates it there), read only by the jobs that release
into it. To register a passkey: set it to an instant an hour or so ahead, release Home, register on Home (应用 ›
个人控制台, 通行密钥) before that instant, then set it back to `closed` and release again (the window also closes by
itself at its instant). The first passkey needs only the window; each later one is proved first by a registered
passkey on the same page. Then check that `GET /api/v1/passkeyStatus` lists only the passkeys you registered, and that
首页's passkey line shows the registrations. Keep at least two (a second device or a security key): removing a passkey
takes a proof by a registered passkey, and the last one cannot be removed.

`DASHBOARD_PASSKEY_RECOVERY` is `off` (also when unset or empty) or `reset`; anything else fails the release. With
`reset`, a registration in an open window needs no registered passkey's proof: only for an owner who has none of the
registered devices. Set it together with a window, register, then set it back to `off` and release again; the
passkeys' panel warns while it is on.

Private services register in Home through the optional Worker secrets `PRIVATE_CATALOG` and `PRIVATE_CATALOG_01` to
`PRIVATE_CATALOG_07`, without publishing their names or configuration in this repository: the release writes the
registration in parts of at most 4 KiB (Cloudflare caps each variable at 5 KB; the unused parts are a single space; at
most 32 KiB in all), and Home joins them in order. The Home release and the production reconciliation job each generate it on
the runner from the newest released private source on the selected source's history (a repair from the private commit
its receipt recorded; [CI/CD](../../docs/ci-cd.md)) and delete the file afterwards; no workflow reads a
GitHub secret for it, and the Home release's generated value replaces any older value in the Worker secrets map. Its
shape is `{registry: {entries, workers, resources}, desired: {version, zones, workers}}`, using the existing registry
and drift-desired fields. A Worker without it keeps the public catalog. Generation failures fail with
`PRIVATE_CATALOG_GENERATION_FAILED` or `PRIVATE_CATALOG_SOURCE_INVALID`; an empty or invalid generated file fails
with `PRIVATE_CATALOG_INVALID`. A registration cannot replace public identities or hide unregistered resources. Home's
`parsePrivateCatalog` is the one validator: the Home release runs it, bundled into the checked archive
(`deploy/private-catalog.mjs`), before the deploy, so an attachment the Worker would refuse fails that release instead
of Home's API. The reconciliation job only reads the registered identities from it.

The ops agent's policy reaches Home the same way, as the optional Worker secrets `OPS_POLICY_00` to `OPS_POLICY_14`
([design §13](design.md#13-ops-policy)): the Home release compiles it with the private catalogue action
(`ops-policy-file`) from the same checked private revision, Home's `parseOpsPolicy` checks it against Home's registry
and the registration attached just before (`deploy/ops-policy.mjs`, bundled into the archive), the script writes it
in parts of at most 4 KiB (Cloudflare caps each variable at 5 KB; the unused parts are a single space), and the file
is deleted with the catalogue. Generation fails with
the generator's own fixed code; a policy Home would refuse fails the release with `OPS_POLICY_INVALID`. No workflow
reads a GitHub secret for it, and no step prints a value. A Home without it runs with the agent off.

Supplemental entries use `public_http` or `link_only`, owner-zone HTTPS links, and the existing groups. A public
probe of an Access-protected service needs its own declared bypass path, a 2xx expectation and a content type.
It makes one fetch per due interval and reads no body, except with `body = "ops_v1"` (`application/json`, `expect`
`[200]`): then the answer is the app's contracts/ops-v1 `OpsStatus`, read up to 32 KiB, and its signals and counters
count as an ops_v1 app's (the tile, the attention items with the entry's `app_only_signals`, a row in the backup
overview); an answer that is not one fails the probe as `content_type`. Supplemental entries add no Ops binding,
control or flow.
Worker configuration and exact storage identities join the same owner views and read-only reconciliation; the
existing outbound ceilings still apply. Source/build identity remains the private release's responsibility.

## 3. Local development

```sh
pnpm install --frozen-lockfile
cp dashboard/.dev.vars.example dashboard/.dev.vars
pnpm --dir dashboard/worker dev
```

The example contains synthetic local values. Wrangler reads the ignored `.dev.vars` beside its configuration.
The dev script prepares the Bazel UI bundle and pins its loopback origin; use local bindings, never `--remote`.
Loopback bypass requires the configured local host rule and no `cf-ray`; `DEV_NOW` affects only those bypassed
requests, never cron or production. Missing local producer bindings and analytics data remain explicit unknowns.

Complete offline flows use the existing Miniflare runtime harness, injected clocks, contract fixtures and outbound
fakes. They need no production credential or personal content. Do not infer live Access, account or business success
from those synthetic checks.

## 4. Checks and release

```sh
bazel test //dashboard:check
bazel build //dashboard
```

The root target builds the canonical release archive; `:check` covers Worker/UI/types/lint/tooling/runtime/CPU and
budget checks. Main publication consumes the tested archive through the existing wrapper, hostname guard,
production gate and reconcile. A branch build does not publish. Current release/order/recovery procedures are in
[CI/CD](../../docs/ci-cd.md); this page does not maintain a parallel deployment command sequence.

## 5. Operations

- Guard controls name one capable service. Desired override and received state are separate. Shed expires; ingest,
  processing, delivery/retries and integrity work keep each producer's contract. [Current controls](../../docs/dashboard-state.md#按服务延后后台工作).
- A disabled canary starts nothing new, while already-queued delivery/consumer work continues to a verdict. It
  verifies only the delivery/summary path, not Email Routing or parsing. [Canary](design.md#54-delivery-and-processing-canary).
- The digest is never sent: its items appear on Home and reach the personal MCP. Reminder dismissal affects Home's
  pages and attention events, not producer health or business retries. [Digest](design.md#55-digest),
  [reminder control](design.md#8-reminder-control).
- Cloudflare refresh may advance a multi-tick drift check. Compare completion time, progress and actual differences;
  a usage refresh alone does not prove a new drift result. [Drift](design.md#7-configuration-drift).

Rollback, stopping a schedule or retiring the service follows the repository's authorized configuration/release
process. Existing durable canary and website request identities must survive; reverting source does not
undo an already-published resource or an external side effect. Remove no live object merely to make a check green.
