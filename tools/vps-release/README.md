# Actions release client

The client uses generated `platform.runtime.v1.RuntimeService` HTTP bindings. It sends frozen workload aliases, source SHA, image digests and UUID identities. The daemon owns Kubernetes resources and admission adapters. The client receives no SSH or Kubernetes credential.

The existing production job supplies independent Access client credentials and `PLATFORM_DEPLOY_TOKEN`. The HTTPS origin comes from the public profile. HTTP uses verified TLS, no redirects/proxies, bounded replies and one wall-clock deadline; logs contain safe codes and verified identities/counts.

## Entrypoints

From the repository root:

```sh
bazel run //tools/vps-release:deploy_cli -- --help
bazel run //tools/vps-release:reconcile_cli -- --help
bazel test //tools/vps-release:check
```

These binaries use the fixed Python/proto/dependency toolchain. Operator configuration is intentionally read from `BUILD_WORKSPACE_DIRECTORY`; it is not a cached build input. Real execution remains the authorized main Actions job, with the same environment secrets, evidence path and concurrency lock.

Paired deployment takes `--source-sha`, `--newsletter-image` and `--platform-image`; the independent gateway uses `--codex-gateway-image` and the independent KV store `--kv-store-image`. Images must match the profile's repositories and full immutable digests. A gateway-only or KV store-only release preserves Newsletter admission and schedule state.

## Persistence and continuation

The same source derives the same creation UUID. Retries repeat the frozen body; conflicting images cannot replace an existing identity. The daemon acknowledges persistence first. Completion additionally requires fresh actual Pod digest, observed generation, process source/request identity and accepting or unsupported admission.

`--expect-current` reads the node status first and sends the selected workloads' deployed source as `expected_source_sha`, so the daemon refuses the creation if another release finished in between (`RELEASE_BASE_CHANGED`); without a deployed source it sends none. Deploy's `deploy-vps` action passes it on every new release (not on `--resume`); a daemon older than the field would refuse it as an unknown query field.

The daemon continues a held or failed release by itself after the retry time in `platform/intent.toml`, so the client keeps observing a stopped release within its budget and fails with the code it stopped with only if it is still stopped when the budget ends; a create that finds an earlier release still holding the daemon's one slot (`RELEASE_HELD`) waits and asks again. A release the daemon sent back to the previous ready images (`release.rollback_after`) answers `RELEASE_ROLLED_BACK`, to a create of the same commit too: the client fails with it at once and never resumes it, so that commit is not released again. Explicit `--resume` uses the original source and current etag, without replacement images; gateway continuation additionally uses `--gateway-only`, KV store continuation `--kv-store-only`. Timeout never cancels the server's persisted operation. Network/429/5xx retry within the original deadline; authentication and schema errors do not extend it.

Reconciliation supports `plan`, `repair` and `resume`. It selects accepted immutable targets from the ledger and keeps the existing manual-pause/drain boundary. Evidence is recorded only after physical verification. Desired annotations, stale snapshots, process health or degraded business counts alone cannot establish a new running release.

`render.py` is offline Kustomize compilation used by bundle preparation; the deployment client never applies its output. Synthetic tests cover lost acknowledgements, strict wire/JSON parsing, identical retries, etag continuation and wrong/stale physical evidence. Live credentials, connectivity and business success require separate observation.
