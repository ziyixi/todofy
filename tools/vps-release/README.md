# Actions release client

The client uses generated `platform.runtime.v1.RuntimeService` HTTP bindings. It sends frozen workload aliases, source SHA, image digests and UUID identities. The daemon owns Kubernetes resources and admission adapters. The client receives no SSH or Kubernetes credential.

The existing production job supplies independent Access client credentials and `PLATFORM_DEPLOY_TOKEN`. The HTTPS origin comes from the public profile. HTTP uses verified TLS, no redirects/proxies, bounded replies and one wall-clock deadline; logs contain safe codes and verified identities/counts.

## Entrypoints

From the repository root:

```sh
bazel run //tools/vps-release:deploy_cli -- --help
bazel run //tools/vps-release:reconcile_cli -- --help
bazel run //tools/vps-release:host_converge_cli -- --help
bazel test //tools/vps-release:check
```

These binaries use the fixed Python/proto/dependency toolchain. Operator configuration is intentionally read from `BUILD_WORKSPACE_DIRECTORY`; it is not a cached build input. Real execution remains the authorized main Actions job, with the same environment secrets, evidence path and concurrency lock.

Paired deployment takes `--source-sha`, `--newsletter-image` and `--platform-image`; the independent gateway uses `--codex-gateway-image`. Images must match the profile's repositories and full immutable digests. A gateway-only release preserves Newsletter admission and schedule state. The KV store is released by [Flux](../flux-release/README.md), whose wait uses this client's status call.

## Persistence and continuation

The same source derives the same creation UUID. Retries repeat the frozen body; conflicting images cannot replace an existing identity. The daemon acknowledges persistence first. Completion additionally requires fresh actual Pod digest, observed generation, process source/request identity and accepting or unsupported admission.

`--expect-current` reads the node status first and sends the selected workloads' deployed source as `expected_source_sha`, so the daemon refuses the creation if another release finished in between (`RELEASE_BASE_CHANGED`); without a deployed source it sends none. Deploy's `deploy-vps` action passes it on every new release (not on `--resume`); a daemon older than the field would refuse it as an unknown query field.

The daemon continues a held or failed release by itself after the retry time in `platform/intent.toml`, so the client keeps observing a stopped release within its budget and fails with the code it stopped with only if it is still stopped when the budget ends; a create that finds an earlier release still holding the daemon's one slot (`RELEASE_HELD`) waits and asks again. While a host converge attempt holds releases (`HOST_CONVERGE_IN_PROGRESS`, up to about an hour) a create or resume is busy the same way: the client asks again every 30 seconds within its budget (a resume reads the release again first), and fails with that code only when the budget ends. A 501 (`UNIMPLEMENTED`) is the daemon's answer, not a dependency to wait for. A release the daemon sent back to the previous ready images (`release.rollback_after`) answers `RELEASE_ROLLED_BACK`, to a create of the same commit too: the client fails with it at once and never resumes it, so that commit is not released again. Explicit `--resume` uses the original source and current etag, without replacement images; gateway continuation additionally uses `--gateway-only`. Timeout never cancels the server's persisted operation. Network/429/5xx retry within the original deadline; authentication and schema errors do not extend it.

Reconciliation supports `plan`, `repair` and `resume`. It selects accepted immutable targets from the ledger and keeps the existing manual-pause/drain boundary. Evidence is recorded only after physical verification. Desired annotations, stale snapshots, process health or degraded business counts alone cannot establish a new running release. `plan` also reads the daemon's authenticated host view and prints it as one `VPS host` notice (armed, the newest converge attempt's phase and code, root's state); the host's state never fails a reconcile, and the reconcile never stores an intent or starts a converge. A `repair` that finds a host converge holding releases (or is refused with `HOST_CONVERGE_IN_PROGRESS`) waits for the hold to end while 15 of its 30 minutes remain, then reads the plan again; past that it answers `not_compared` with a notice and exit 0. An explicit `resume` waits like the release client and fails with the code when its budget ends.

## Host converge

`host_converge.py` is Deploy's `VPS host converge` job and the converge-only dispatch (`vps-host-converge.yml`); the contract is `contracts/host-converge-v1`, the daemon's side `platform/src/personal_cloud/deployment/README.md` "Host converge". `store` sends the intent and token main's CI signed (`tools/deploy-state/host_input.py` found and checked them) with the Newsletter and platform-runtime digests the Deploy run released (`SetHostIntent`), and writes the stored intent's etag. `start` asks for attempts (`StartHostConverge`, a new UUID4 each) against that etag, or without `--etag` against the intent the daemon already stores, and follows each through the authenticated host view every 10 seconds (well inside root's 120-second echo wait), matching root's answers by the attempt's `agent_request_id`. Retryable answers (the contract's retryable class and the daemon's `UNAVAILABLE`) are tried again after 30, 60, 120 and 240 seconds while ten minutes remain before the job's deadline. Every run ends with one JSON line and one annotation: notices `HOST_CONVERGED`, `HOST_ALREADY_CONVERGED`, `HOST_PENDING` (the deadline, a broken transport or a hold the daemon ended unanswered: never a success; the daemon carries the attempt on), `HOST_UNARMED`, `HOST_INTENT_UNSUPPORTED` (a daemon without the methods), `HOST_INTENT_SUPERSEDED`, `HOST_INTENT_MISSING` and `HOST_CONVERGE_DISABLED`, else a warning with the code. It always exits 0.

`render.py` is offline Kustomize compilation used by bundle preparation; the deployment client never applies its output. Synthetic tests cover lost acknowledgements, strict wire/JSON parsing, identical retries, etag continuation and wrong/stale physical evidence. Live credentials, connectivity and business success require separate observation.
