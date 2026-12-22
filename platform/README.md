# VPS runtime · VPS 运行层

[Flux](flux/README.md) releases the Codex gateway and the KV store; the Newsletter engine and this runtime still go through our own daemon. GitHub Actions calls the daemon's typed HTTPS release API through Access and an independent bearer. The official Kubernetes SDK applies only the configured namespace resources; the durable SQLite ledger and physical observations own release progress.

Build and check from the repository root:

```sh
bazel build //platform --platforms=//tools/bazel/images:linux_amd64 --embed_label=<full-source-sha>
bazel test //platform:check
```

`//platform:bootstrap_bundle` prepares the separate public installer input. Normal publication and deployment stay in Actions. Linux checks require Docker for the offline image probe and a separate privileged, API-only k3s fixture on loopback port 6443. The native k3s test runs the original SSA assertions and removes its unique container and volume. `//platform:apparmor_test` compiles the [reviewed AppArmor policy](apparmor/README.md) with Bazel's pinned Ubuntu parser and includes.

```mermaid
flowchart LR
  GitHub[GitHub Actions] --> Access[Cloudflare Access / Tunnel]
  Access --> API[FastAPI deployment daemon]
  API --> Ledger[Persistent SQLite release ledger]
  API --> K3s[k3s / containerd]
  K3s --> Observer[Observer image / CronJob]
  Observer --> Fleet[Cloudflare Fleet / Home]
```

A paired runtime release closes Newsletter admission and suspends its trigger. Its durable drain must be frozen and
free of active work before replacing the engine. Historical unknown outcomes remain unchanged and
visible as degraded business health; they do not authorize a retry. The daemon upgrades itself first, then uses the new
version's baked Kustomize resources. Checkpoints survive restart. Only physical Pod image IDs, observed
Kubernetes generations and process-baked source SHA/request ID prove the running version. After those
checks it resumes Newsletter and reports ready. A held or failed release continues by itself after the retry time in
[intent.toml](intent.toml) ([Convergence](src/personal_cloud/deployment/README.md#convergence)), or at once through an
explicit same-ID, current-etag resume; retrying CreateRelease alone never reopens admission or forces ambiguous
deliveries.

| Directory | Responsibility |
| --- | --- |
| `src/personal_cloud/deployment/` | Typed API, durable release states, namespace operations, signed operations channel, the messenger to root's host agent ([Host converge](src/personal_cloud/deployment/README.md#host-converge)) |
| `src/personal_cloud/status_daemon/` | Bounded actual runtime observations and adapters |
| `src/personal_cloud/observer/` | Read-only observations and signed receipts from the observer image |
| `src/personal_cloud/backup/` | The daily `platform-backup` CronJob: SQLite snapshots of Newsletter and the release ledger into Storage ([VPS backup](../storage/docs/vps-backup.md)), their offline restore, and `personal-cloud restore`, which the installer runs on a new disk |
| `k3s/` | Standard Kustomize runtime, volumes, least-privilege bootstrap resources and the namespace's [workload admission policy](k3s/admission/README.md) |
| `flux/` | [Flux](flux/README.md): its two controllers with the grants they hold, and the services it releases |
| `checks/` | The workload admission policy's Python mirror, its crafted cases and the check of the policy against the base commit's workloads (CI's Changes job) |
| `systemd/` | Host boundary contract; unit templates are in `tools/vps-bootstrap/prepare.py` |
| `versions.json` | Pinned k3s and manifest compiler versions/checksums |
| `../tools/vps-release/` | Actions HTTP client; no host commands or runtime source imports |
| `../tools/flux-release/` | What Deploy runs around a Flux release: fill in the commit, wait for the running Pod |
| `../tools/vps-bootstrap/` | One-time privileged installer and public bundle preparation |

Newsletter, the daemon, the Codex gateway and the [KV store](../kv-store/README.md) have separate images. They carry
the release's source SHA and are promoted from the exact tested image tar; deployment uses registry digests. The daemon Deployment and observer
CronJob use the same platform image. No application executable or Python dependencies are installed on
the host. If k3s stops, Fleet marks observations stale or missing rather than guessing unit states.

The daemon is also the release side of root's host agent ([host-converge-v1](../contracts/host-converge-v1/README.md)):
it stores the intent GitHub signed and, on an armed host with its releases settled, hands it with its bundle to root
through a directory it owns, holding releases until root answers; `GetNodeStatus?view=host` reports the result. It
mounts the host's host-converge directory whole, so the pod starts whether or not a converge laid it out.

The Codex gateway and the KV store each have a directory of their own ([k3s/codex-gateway](k3s/codex-gateway/kustomization.yaml),
[k3s/kv-store](k3s/kv-store/kustomization.yaml)), which Deploy pushes as an artifact and Flux applies
([flux-release](../tools/flux-release/README.md)). The daemon only reports them.

A gateway release does not change Newsletter admission or its daily trigger, and the gateway is the only Pod that mounts
the existing Codex login volume.
The data-plane K3s Tunnel (`platform/k3s/newsletter/services-tunnel.yaml`) routes its exact inference prefix through a
separate path-scoped Access application. Gateway process health is separate from login, quota and actual inference results.
The KV store has its own volume (`kv-store-data`), path-scoped Access application and backup CronJobs.

The owner separately authorizes the prepared one-time bootstrap. Initial engine admission stays frozen until the
first verified API release. See [rebuild](../docs/rebuild.md) for configuration, secrets and recovery limits.
Synthetic tests do not prove Codex login, external providers or a live new server.
The legacy editorial config-sync process downloads validated content bundles; it does not reconcile
infrastructure or choose executable releases. System installation and disaster recovery remain privileged.

The owner-authorized native Actions connection manages cluster-scoped Kubernetes resources and new application
resources. Its short-lived CI identity is separate from the namespace-scoped runtime daemon and business Pods.
Newsletter releases retain their drain and physical verification contracts. The private
runbook owns the initial trust handoff and connection checks.

Normal main publication applies the canonical observer discovery grants before the VPS rollout. Fleet's
consumer publishes first; the observer then reports labelled workloads across namespaces using read-only lists.
