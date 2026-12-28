# VPS runtime · VPS 运行层

[Flux](flux/README.md) releases every service here, and K3s itself, from what Deploy published. This runtime reports what
the cluster runs (`platform.runtime.v1`); it changes no Kubernetes object.

Build and check from the repository root:

```sh
bazel build //platform --platforms=//tools/bazel/images:linux_amd64 --embed_label=<full-source-sha>
bazel test //platform:check
```

`//platform:bootstrap_bundle` prepares the separate public installer input. Normal publication and deployment stay in Actions. Linux checks require Docker for the offline image probe. `//platform:apparmor_test` compiles the [reviewed AppArmor policy](apparmor/README.md) with Bazel's pinned Ubuntu parser and includes.

```mermaid
flowchart LR
  Deploy[GitHub Actions: Deploy] -->|attested artifact| Registry[GitHub packages]
  Registry --> Flux[Flux in k3s]
  Flux --> Services[Newsletter, Platform, Codex gateway, Book conversion]
  Services --> Status[Status API]
  Status -->|Access / Tunnel| Deploy
  Services --> Observer[Observer CronJob]
  Observer --> Fleet[Cloudflare Fleet / Home]
```

The observer converts filesystem block counts to bytes using the Linux fragment size. On macOS, local tests
use the filesystem block size reported by Darwin.

A release replaces a service's Pod. Newsletter finishes its running step first
([stopping](../newsletter/docs/deployment-drain.md)), and historical unknown outcomes stay as they were. Only the
running Pod's image digest and the commit and request its process was built and started with prove which release runs;
Deploy waits for them before it records the release. Flux keeps trying a release that does not come up, and a revert on
`main` goes back.

| Directory | Responsibility |
| --- | --- |
| `go/cmd/platform/` | The image's one program, on the [service framework](../docs/service-kit.md): `status-daemon`, `observer`, `observer-systemd`, `job platform-backup`, `restore`, `rebuild`, `reach`, `trace-token`, `probe` |
| `go/status/` | The [status API](go/status/README.md): what the configured workloads run |
| `go/observer/`, `go/systemd/` | The observer CronJob: read-only observations and signed receipts ([observer](../fleet/docs/observer.md), [host boundary](systemd/README.md)). A new disk starts its sequence from the current Unix minute so five-minute reports can resume after a disk loss. |
| `go/backup/` | The daily `platform-backup` job: SQLite snapshots of Newsletter's database into Storage ([VPS backup](../storage/docs/vps-backup.md)), their offline restore, and `platform restore`, which the installer runs on a new disk |
| `go/kube/`, `go/newsletter/` | The read-only Kubernetes client, and Newsletter's monitoring routes |
| `go/reach/` | What the installer asks of the Pod network from inside the daemon's container: the API server, the cluster's DNS and each fixed resolver |
| `faults/` | Fault tests of the real program: Kubernetes, Newsletter, Fleet and Storage hang or answer with nonsense, the disk is full, the process is killed, the trace store is silent |
| `k3s/` | One Kustomize directory per service, the K3s upgrade ([k3s/platform/host-upgrade](k3s/platform/host-upgrade/k3s.yaml)), volumes, least-privilege bootstrap resources and the namespace's [workload admission policy](k3s/admission/README.md) |
| `flux/` | [Flux](flux/README.md): its two controllers with the grants they hold, and what it releases |
| `checks/` | The workload admission policy's Python mirror, its crafted cases and the check of the policy against the base commit's workloads (CI's Changes job) |
| `systemd/` | Host boundary; the units an install writes are in `tools/vps-bootstrap/k3s_files.py` and `node_address.py` |
| `versions.json` | Pinned versions and checksums of K3s and of the two tools every private operation fetches (kubectl, cloudflared) |
| `../tools/flux-release/` | What Deploy runs around a Flux release: fill in the commit, wait for the running Pod, and the reconcile's comparison |
| `../tools/vps-bootstrap/` | One-time privileged installer and public bundle preparation |

Newsletter, this runtime, the Codex gateway and [book conversion](../books-convert/README.md) have separate images and
separate releases, each with a directory of its own under `k3s/`. The images carry their source SHA and are promoted from
the exact tested image tar; releases name registry digests. The runtime, the observer, the backup job and the cluster's
Tunnel connector are the platform's release. No application executable or Python dependency is installed on the host. If
k3s stops, Fleet marks observations stale or missing rather than guessing unit states.

Each report and backup, and each request to the status API, is one trace in the
[trace store](../traces/README.md) ([`packages/go-tracing`](../packages/go-tracing/README.md)). The daemon never holds the
Fleet report key: an init container of its Pod makes the store's token from it, in memory.

A gateway release does not touch Newsletter, and the gateway is the only Pod that mounts
the existing Codex login volume.
The cluster's Tunnel (`k3s/platform/services-tunnel.yaml`) routes its exact inference prefix through a separate
path-scoped Access application. Gateway process health is separate from login, quota and actual inference results.

The owner separately authorizes the one-time bootstrap. See [rebuild](../docs/rebuild.md) for configuration, secrets and
recovery limits.
Synthetic tests do not prove Codex login, external providers or a live new server.
Flux delivers Newsletter's validated content configuration as a signed OCI artifact into `ConfigMap/settings-newsletter`
under a narrow role (`platform/flux/README.md`); it cannot modify other resources or executable releases.

The owner-authorized native Actions connection manages cluster-scoped Kubernetes resources and new application
resources, Flux's own install among them. Its short-lived CI identity is separate from Flux's and the business Pods'.
The private runbook owns the initial trust handoff and connection checks.

What the observer may list outside its own namespace is in
[flux/controllers/observer.yaml](flux/controllers/observer.yaml). Private administration applies it, never a release, so
merge and apply a wider grant before the observer that needs it is released. Fleet's consumer publishes before the
observer does.
