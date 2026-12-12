# Deployment controller

The daemon accepts the generated `platform.runtime.v1` Create/Get/ResumeRelease API. It renders the
baked Kustomize List rather than receiving manifests, shell commands, logs or provider credentials.
The initial deployment profile supports Newsletter and Platform: both targets have one source SHA
and creation UUID, with separate immutable image digests. Callers cannot supply generation; it is
observed from Kubernetes. Repository images are restricted to the configured owner's
`todofy-newsletter`, `todofy-platform` and `todofy-codex-gateway` packages.

Codex gateway releases select one `codex-gateway` target and use their own deterministic creation
identity. They apply only that Deployment, Service and release ConfigMap, then verify its baked
source SHA, startup request ID and running digest. They do not call Newsletter admission or change
its CronJob. Two-workload runtime configurations remain valid during the first daemon upgrade.
Reconciliation selects the latest ready target for each configured workload from the existing ledger,
so a gateway-only release retains the previously accepted Newsletter and Platform identities. Repair
still respects Newsletter's manual pause and uses its established drain protocol when the pair is selected.

FastAPI authorizes the independent release bearer before consuming request bytes. Cloudflare Access
protects the external machine transport. Actions holds neither SSH nor Kubernetes credentials. The
pod's projected identity is namespace scoped; the official SDK owns Kubernetes HTTP and token
rotation. Newsletter's existing private drain protocol is used through httpx, without importing its
application. Credentials come only from environment variables.

The owner-only SQLite ledger freezes targets and request identity. Repeating a create returns the
same record; changing its body conflicts. An unfinished operation blocks another release. A create that names
`expected_source_sha` is compared, under the controller's step lock, with the selected workloads' deployed source
(`Store.accepted_targets`) before the ledger accepts it; another source, or none yet, is `RELEASE_BASE_CHANGED`.
Resume
requires the exact current etag and an independently deduplicated UUID. Held/failed operations never
restart automatically. [release-ledger-v1](../../../../contracts/release-ledger-v1/README.md) states these rules in
Lean, proves at most one release is ever unfinished and the deployed release never moves back, and
`platform/tests/deployment/test_release_ledger_contract.py` replays its traces on the store.

The durable checkpoints are:

1. Suspend daily triggers, begin `release-<source SHA>` admission drain, wait for tracked work and
   reject active, closing or uncertain local activity, then freeze without a force option. Historical unknown
   outcomes do not block a quiescent release; their records and degraded business health remain visible.
2. Record `install_self` before updating the daemon. The new image's baked SHA and actual startup
   UUID determine when the new controller has taken over. The old controller's baked manifests
   cannot stand in for the new source version.
3. Apply the new image's baked resource List, preserving the mounted configuration, namespace and
   fixed resource scope. The observer CronJob uses the same Platform digest and stays enabled;
   Newsletter's daily CronJob alone is suspended. Record `self_apply` before updating the daemon's
   final pod template again.
4. Verify actual running container manifest digest, observed generation, independent process build
   SHA/startup UUID and healthy frozen admission. Missing or conflicting facts never become ready.
5. Activate release ConfigMaps, resume admission, unsuspend daily triggers and verify a fresh
   accepting runtime receipt.

Active checkpoints recover after process replacement. Each effect is either idempotent or checked
through its durable upstream identity. Dependency failures are held, unexpected failures are failed,
and both require explicit continuation. This is not an automatic rollback system.

Baked manifests use the `personal-cloud` server-side apply manager without forced ownership takeover.
They exclude release ConfigMap `data.phase` and only Newsletter daily CronJob `spec.suspend`.
Those fields use the separate `personal-cloud-runtime-status` apply manager. Its forced requests are
strictly limited to `phase=applying|activated` or the daily trigger's boolean `suspend`; callers cannot
add another field. This also claims an unchanged bootstrap `suspend=true` before the manifest manager
relinquishes it, preserving suspension throughout the first release. Each release ConfigMap receives
`phase=applying` immediately after its new manifest; activation uses the same operational manager.
The observer's enabled state remains in its canonical manifest.

Deployments and CronJobs declare their Fleet alias with `fleet.ziyixi.science/workload` on both
the resource and its Pod template, and the app they belong to with `app.kubernetes.io/part-of` (an
app.toml id; `tools/service-catalog/completeness.py` checks both). Primary Deployments use the configured
workload key; the config sync Deployment and CronJobs use their existing resource names. These aliases fit
the 32-character safe-alias contract. Discovery reads these declarations across namespaces, so a newly declared
service does not require a separate Fleet endpoint registry. Labels do not alter workload selectors
or release provenance annotations.

A lost resume response can mean the new service already accepts work. A late failure therefore
tries to suspend further cron triggers, reports the actual admission state and remains held. It
does not invent a closed gate, forcibly reopen a gate, or override another drain operation. Explicit
resume retries the original durable control identity. Business health can be degraded by later
unknown operations while the independently verified release remains ready; process health and
business outcome are separate observations.

## Operations channel

Beside releases, the daemon answers `platform.ops.v1` (`proto/platform/ops/v1`) under `/api/ops/v1/`: Home starts
one operation from a closed list and reads its outcome. `ops_commands.py` is separate from the release state
machine; it never reads or changes a release, admission or Kubernetes object.

- Authority: the prefix's own Access application at the edge, then the operations bearer `PLATFORM_OPS_TOKEN`
  before any request byte is read, then an Ed25519 signature of the request's other fields (sorted, compact wire
  JSON) by a key from `PLATFORM_OPS_PUBLIC_KEYS` (`{"<key_id>": "<unpadded base64url raw public key>"}`, at most
  four). The daemon decodes the body and encodes it again: a body whose field values the codec would rewrite (for
  example `expires_at` with a `.000` fraction) is `INVALID_ARGUMENT`, not a bad signature. Key order and whitespace
  in the body do not matter; the signature covers the canonical bytes. The release bearer is refused on this prefix
  and the operations bearer on release paths. The VPS holds public keys only.
- Freshness: `expires_at` is in the future and at most ten minutes ahead. A nonce is spent once (`ops_nonces`);
  the same nonce with the same signed fields answers the operation it started, and the operation's id is its nonce.
- Execution: one worker runs accepted operations in order, and a request while one is open is refused `busy`. A
  restart never starts an interrupted operation again (`interrupted`). `newsletter_notion_reconcile` and
  `newsletter_notion_retry` call Newsletter's `/internal/ops/notion/reconcile` and `/internal/ops/notion/retry` with
  `NEWSLETTER_OPS_TOKEN`; Newsletter decides what to change ([Notion](../../../../newsletter/docs/notion.md)).
  Receipts (`ops_receipts`) keep fixed outcome codes and Newsletter's counts only. Newsletter answers at the latest
  150 s after a call arrives and the daemon waits 180 s, so a slow Notion gives a receipt with counts, not
  `newsletter_unavailable`. A receipt the ledger could not write is written again before the next operation is
  claimed, without calling Newsletter again.
- Retention: spent nonces one day after they expire and finished receipts for 90 days, pruned on the next request,
  in the release ledger's SQLite file.
- The channel is off until `PLATFORM_OPS_TOKEN` is set. Then every operations setting must be valid, and both
  operations tokens distinct from each other and from the release, send and monitor credentials; otherwise the daemon
  starts with the channel off and reports `ops_channel: invalid` in its node status (Fleet raises `ops_channel_invalid`
  for Home). The daemon's manifest references the three settings as optional Secret keys.
- Enabling: the owner adds `PLATFORM_OPS_TOKEN` and `PLATFORM_OPS_PUBLIC_KEYS` to the existing `platform-settings`
  Secret and `NEWSLETTER_OPS_TOKEN` to `newsletter-settings` by hand, and keeps them in the private bootstrap input
  (`platform_env`, `newsletter_env`): `tools/vps-bootstrap` carries them into the same Secrets on a rebuild and
  refuses values the daemon or Newsletter would refuse. Pods read the keys when they start: restart Newsletter, then
  `platform-runtime`. Check the values first (each token 24 to 512 characters without whitespace, the keys as
  above): with `PLATFORM_OPS_TOKEN` set, an invalid or missing setting keeps only the operations channel off (the
  release and status APIs keep serving) and raises `ops_channel_invalid` on Home. Fix the setting and restart
  `platform-runtime`.
- Shutdown: the worker stops claiming, the release controller closes first, then the worker is joined. An operation
  still running is recorded `interrupted` on the next start.

`tests/deployment/test_ops_commands.py` covers signatures, expiry, replay, the whitelist, receipts, restart and the
separation of the two bearers with generated keys and a fake Newsletter. It does not prove the Access application,
Home's signer or a live Newsletter call.

`PLATFORM_STATE_DIR` defaults to `/var/lib/personal-cloud`. The ledger and SQLite WAL/SHM are mode
0600. It stores durable release metadata only; it never installs binaries or replaces host programs.
The daemon and observer run as Kubernetes workloads using the Platform container image.
`PLATFORM_DEPLOY_TOKEN` and `NEWSLETTER_SEND_TOKEN` must be distinct machine secrets, like the optional
operations tokens above; none is stored in the ledger, response or image. Token/schema/configuration
errors fail startup. Dependency availability does not serve as a process liveness probe.

Tests under `platform/tests/deployment` use synthetic ledgers, ASGI transport and SDK calls with fake
HTTP responses. Two release cycles exercise real SDK serialization against a bounded ownership model,
including bootstrap co-ownership, legacy operational ownership and conflicts from the old manifest policy.
They also cover authenticated typed requests, conflict/retry/resume, self replacement, template provenance,
real-evidence requirements, unknown work and a lost resume response. They do not prove a real K3s
rollout, Access transport, container-runtime imageID format or business success.
