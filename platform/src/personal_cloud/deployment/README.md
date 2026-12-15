# Deployment controller

The daemon accepts the generated `platform.runtime.v1` Create/Get/ResumeRelease API. It renders the
baked Kustomize List rather than receiving manifests, shell commands, logs or provider credentials.
The initial deployment profile supports Newsletter and Platform: both targets have one source SHA
and creation UUID, with separate immutable image digests. Callers cannot supply generation; it is
observed from Kubernetes. Repository images are restricted to the configured owner's
`todofy-newsletter`, `todofy-platform`, `todofy-codex-gateway` and `todofy-kv-store` packages.

Codex gateway releases select one `codex-gateway` target and use their own deterministic creation
identity. They apply only that Deployment, Service and release ConfigMap, then verify its baked
source SHA, startup request ID and running digest. They do not call Newsletter admission or change
its CronJob. Two-workload runtime configurations remain valid during the first daemon upgrade.
Reconciliation selects the latest ready target for each configured workload from the existing ledger,
so a gateway-only release retains the previously accepted Newsletter and Platform identities. Repair
still respects Newsletter's manual pause and uses its established drain protocol when the pair is selected.
KV store releases take the same one-target path with the `kv-store` target and their own creation identity; they
apply its Deployment, Service, release ConfigMap and its `kv-store-flush` and `kv-store-backup` CronJobs.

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
requires the exact current etag and an independently deduplicated UUID; the controller makes the same resume itself
after the declared retry time (see "Convergence"). [release-ledger-v2](../../../../contracts/release-ledger-v2/README.md) states these rules in
Lean, proves at most one release is ever unfinished, the deployed release never moves back to an older one and a
release goes back at most once, only to what its workloads deploy, and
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
5. Activate release ConfigMaps, resume admission and unsuspend daily triggers.
6. At the `connector` checkpoint, ask the host to run the image's pinned connector build
   ([connector.py](connector.py), [connector-upgrade-v1](../../../../contracts/connector-upgrade-v1/README.md)):
   write a request (one identity per release and build, the same after a restart) into the request directory the host
   gives the daemon's user, read root's helper's status, and echo the helper's root nonce only after an authenticated
   machine request reached the daemon after the helper started waiting, which is the deploy client's poll through the
   new connector. The checkpoint never holds the release: it moves on once the helper answered this request, after at
   most 540 s, at once on a host without the protocol marker (one the owner's converge has not moved to the bridge),
   about 90 s after its first write when the idle helper answered neither it nor its two nudges (a watch its start
   limit stopped) or 30 s after it answered that it could not read the file; a failure in the bridge's directories
   never holds it either, it only waits out the 540 s.
7. Verify a fresh accepting runtime receipt.

Active checkpoints recover after process replacement. Each effect is either idempotent or checked
through its durable upstream identity. Dependency failures are held and unexpected failures are failed; the controller
continues both by itself, and sends back a release whose images do not come up (below).

## Convergence

[platform/intent.toml](../../../intent.toml) declares the state the VPS runtime converges toward; the image bakes it
beside the package and `intent.py` refuses anything but its exact shape at startup. The controller compares what it
observes with it on every tick and takes the next step itself, so no release waits for a person:

- **A stopped release continues by itself.** Once the newest release has been held or failed for `release.retry_seconds`,
  the controller resumes it at the checkpoint it reached, with its own continuation identity (a UUIDv5 of the release
  and its etag, so a resume repeated after a lost write is the same one). It is the same ledger call an explicit
  resume makes, so the ledger's rules and proofs are unchanged; an explicit resume still works and goes first.
- **A release whose images do not come up goes back.** When a release stopped again at `install_self`, `apply`,
  `self_apply` or `verify` (a standalone release: `apply` or `verify`) after `release.rollback_after` continuations,
  the next continuation sends it back instead (`Store.roll_back`, once per release): its targets become what its
  workloads deploy (`accepted_targets`, all of one earlier source) under the same identity and creation identity,
  its original body is kept in the body's `rolled_back_from`, and it runs again from `install_self` (standalone:
  `apply`) with the admission key it began with. The new daemon applies the previous daemon first, which finishes the steps it knows (a daemon without
  this code reads only `request_id` and `targets`), and the release ends ready on the previous images. Its
  `error_code` reads `RELEASE_ROLLED_BACK` from then on, a create of the same commit answers with it, so Deploy never
  releases that commit again (`tools/vps-release` fails with that code) and the next commit that changes the unit
  does. A drain, which waits for running work, never goes back, nor a release past `activate` (its images verified),
  a repair, one that already went back, or one whose workloads deploy no single earlier source (a first release). A daemon image that never starts cannot send anything
  back: Recreate leaves no daemon running, and the break-glass restart applies.
- **A drain that only leftover activity holds up is remedied.** Leftover: Newsletter reports tracked activity and no
  running edition, workflow attempt, packet, delivery or Notion write, and no collection run (`controller.leftover`),
  such as an activity left uncertain after a cancelled model call. Once a release's drain has seen only that for
  `drain.stale_seconds`, the controller restarts the Deployments in `drain.restart`, in order, through
  `Kube.restart`: one Pod template annotation (`personal-cloud.ziyixi.science/restarted-at`) owned by its own apply
  manager (`personal-cloud-convergence`), as `kubectl rollout restart` does; `intent.RESTARTABLE` limits it to the
  Codex gateway and Newsletter, never the daemon. The gateway goes first because it keeps execution contexts in
  memory. Newsletter's startup settles the activity, and while its new Pod starts the drain waits instead of stopping.
  A remedy runs at most once per `drain.wait_seconds` for a release, and again after it continues.
- **Running work is waited for.** Busy work that is not leftover is never restarted; the drain stops after
  `drain.wait_seconds` and continues after the retry time, as often as it takes.
- **The ledger's releases arrive by themselves.** While no release is unfinished, at most every
  `rollout.poll_seconds`, the controller reads `rollout.json` from the configured repository's `deploy-state` branch
  (`rollout.Ledger`: no credentials, at most 64 KiB) and creates, oldest first, the first signed release its store does
  not hold, with exactly the body a `CreateRelease` call with it makes. Deploy signs each entry with a key derived from
  `PLATFORM_DEPLOY_TOKEN`, which this daemon already holds, so an entry any other writer of that public branch made is
  left out ([The VPS rollout](../../../../tools/deploy-state/README.md#the-vps-rollout)); a workload set this daemon
  does not run, or an identity already spent on other targets, is refused like the same call. The store keeps every
  release it accepted, so an entry deployed already, sent by Deploy too or written back later, changes nothing. The
  last read's outcome is `Controller.pull_error` (`ROLLOUT_UNAVAILABLE`, `ROLLOUT_UNSIGNED`, `ROLLOUT_REFUSED`).

Actions writes the revision to converge to and observes: Deploy puts the signed release on the ledger, then
`tools/vps-release` asks for the same release (one identity, so the two paths meet in the store) and keeps observing a
held release within its budget (the daemon continues it); a create that finds an earlier release still holding the
daemon's one slot waits for it and asks again. Its failure is the code a release is still stopped with when the budget
ends; the daemon still releases what the ledger holds once it can read it.

`tests/deployment/test_convergence.py` covers the declared file, the continuation, the remedy and its limits with the
release fixtures, and `tests/deployment/test_rollout.py` the signature, the read and the pull; they do not prove a real
rollout or Newsletter's startup recovery against a live gateway.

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

## Host converge

The daemon is the release side of root's host agent ([host_converge.py](host_converge.py),
[host-converge-v1](../../../../contracts/host-converge-v1/README.md)). Three methods, all under the release bearer:

- `SetHostIntent` stores the canonical intent GitHub signed, its token (input only, never answered) and the Newsletter
  and platform images of the release that signed it, whole, in the `host_intent` table of the release ledger's SQLite
  file (`host_store.py`; the release tables are unchanged). An intent the agent's decoder would refuse is
  `INVALID_ARGUMENT`; one ordered before the stored one by `(epoch, sequence)` is `HOST_INTENT_STALE`. The answer's
  `etag` follows the content, which is also why the method takes no `request_id`: the same input answers the same etag
  again, and a retry after a later intent was stored is refused, since that one supersedes it.
- `StartHostConverge` names the stored intent's etag and a fresh request ID, which names the attempt in the API and
  keys Newsletter's gate; the same ID again answers the same attempt (another etag under it is
  `HOST_CONVERGE_CONFLICT`). Root sees another request ID, a UUID4 the daemon makes for every accepted attempt
  (`agent_request_id`), so no answer root stored or still shows for an earlier request passes for this one. The
  contract's codes are answers, not errors: `phase: refused` with `HOST_CONVERGE_IN_PROGRESS` (an attempt still runs or
  keeps Newsletter's gate closed), `UNARMED` (no `status/protocol`), `RELEASE_ACTIVE` (a release is unfinished or the
  newest is not ready), `INTENT_NOT_CURRENT` (the newest ready Newsletter and platform releases deploy other images
  than the intent came with) or, after an attempt ended `HOST_AGENT_UNRESPONSIVE` or `HOST_CONVERGE_STALLED`, that
  code again until the intent changes or root shows a new sign of life (its status or arm report changed). A refusal
  is not stored. `[host_converge] enabled = false` in the declared intent refuses every start
  (`HOST_CONVERGE_DISABLED`).
- `GetNodeStatus?view=host` adds `host` to the node status, only for the release bearer (it counts as the machine
  request an echo waits for): `armed`, the stored intent, the newest attempt, root's `status.json` (no nonce) and the
  upgrade helper's status (no nonces or digests). Without `view` the answer is unchanged, so Fleet's reads stay as
  they were.

An accepted attempt holds releases: create (of an unknown release), a new resume (a retry of an accepted one is answered
as before), reconcile and the controller's own continuations and pulls are `HOST_CONVERGE_IN_PROGRESS` until it ends
and Newsletter's gate is open again, and never longer than its hold (`hold_expire_time`: the current deadline and 30 s
for the loop step that applies it). It moves in the controller's loop, outside the step lock: `draining` (record the
gate as `beginning`, so a begin whose answer is lost is still resumed, then begin and freeze Newsletter's gate under
`host-<request_id>`; work still tracked after 60 s, or another deployment's gate, is `NEWSLETTER_ACTIVE`), `fetching`
(the bundle's blob, anonymously by digest from the platform package, within 300 s: `bundle_fetch.py`, then
`request.json` with one rename after the attempt records it `sent`), `sent` (root's `received` within 120 s of the
write, else `HOST_AGENT_UNRESPONSIVE`) and `running` (root's final answer within 3000 s of the write, else
`HOST_CONVERGE_STALLED`; root's nonce echoed as the connector bridge echoes its own). A deadline is applied before
anything root wrote at that step: a late `received` neither moves the attempt on nor extends the hold, and no nonce is
echoed after it, so root changes nothing. Every end resumes the gate whenever a begin may have been sent (Newsletter
refuses a key it never began, which ends that part too). An attempt changes only the ledger columns a step names
(`HostLedger.update`), so ending it never writes back a gate it read before the step closed it. A failure before the
write ends the attempt with `error_code` `UNAVAILABLE` (Newsletter, the registry or a file) or `INTERNAL`; after it,
only root's answer or a deadline does, except a request the daemon recorded as sent but never renamed in (it stopped
in between): renamed when it comes back within the 120 s, else dropped and `UNAVAILABLE`. Files are written 0600 by
the daemon's user, from a new temporary file opened with `O_EXCL|O_NOFOLLOW`, then renamed (`host_files.py`); reads
refuse links, other file types and anything over the contract's caps. The daemon never deletes `request.json`.

The pod mounts the host's `/var/lib/personal-cloud/host-converge` whole (`DirectoryOrCreate`), at
`/run/personal-cloud/host-converge` to write in `request/` and read-only at `/run/personal-cloud/host-converge-ro`
for `status/`; the children's owners and modes decide what it may do. On a host the converge has not reached, kubelet
creates only that parent, root's 0755, which is the layout's own parent, so the converge takes it and adds the
children; children kubelet made would be refused (`CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`). A converge that rolls back
keeps the parent even when it made it, so a pod that mounted it during the run never holds a removed directory. The
admission policy lists the parent alone.

GitHub calls them from two places ([CI/CD](../../../../docs/ci-cd.md#host-converge)): Deploy's `VPS host converge`
job stores the intent CI signed for the platform release's commit with that release's images, then starts one attempt
and polls the host view every 10 s; the converge-only dispatch (`vps-host-converge.yml`) starts one against the stored
intent. Deploy's release client waits out `HOST_CONVERGE_IN_PROGRESS` within its window, and the reconcile reads the host
view only to report it. A daemon from before these methods answers their routes `NOT_FOUND` and `view=host`
`INVALID_ARGUMENT`; callers read either (and `UNIMPLEMENTED`) as not supported. `tests/deployment/test_host_converge.py` covers every acceptance rule, the hold and its
deadlines, the drain, the files and the view against the contract's fixtures, and the bundle fetch against a
synthetic registry; the clean-host drill covers the mounts on a real node (`tools/vps-bootstrap/drill/daemon_host.py`).
Neither sends an accepted attempt to a real agent.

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
