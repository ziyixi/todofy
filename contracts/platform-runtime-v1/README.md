# Personal-cloud runtime v1

The `platform.runtime.v1` API observes explicitly configured workloads independently of their business code. Source:
[`runtime.proto`](../../proto/platform/runtime/v1/runtime.proto) and
[`runtime_service.proto`](../../proto/platform/runtime/v1/runtime_service.proto). The generated
[`JSON Schema`](platform-runtime-v1.schema.json) publishes one `$defs` entry per message. The generated
types are the application contract, in Go (the service and the observer), Python (Deploy's reader,
[`tools/flux-release`](../../tools/flux-release/README.md)) and TypeScript (Fleet); do not maintain competing
dictionaries or DTOs.

| Method | HTTP | Response |
| --- | --- | --- |
| `GetNodeStatus` | `GET /api/v1/nodeStatus` | `NodeStatus` singleton |
| `ListWorkloads` | `GET /api/v1/workloads?page_size=16` | `ListWorkloadsResponse` |
| `GetWorkload` | `GET /api/v1/workloads/{workload_key}` | `WorkloadStatus` |
| `GetDelivery` | `GET /api/v1/deliveries/{delivery}` | `Delivery` |

[Flux](../../platform/flux/README.md) releases the workloads; this API only reports what runs.

Read-only node/workload observations are served over the private in-cluster transport and, for Deploy and the
reconcile, behind Cloudflare Access on the runtime host. The API never accepts shell commands, YAML, paths, URLs,
namespaces, arbitrary provider selectors, mutable tags or image repositories. Configuration maps public aliases to reviewed
private adapters.
Unknown resources return standard `google.rpc.Status`/`NOT_FOUND`; malformed names/body values are
`INVALID_ARGUMENT`. Requests and replies are generated snake_case wire JSON. They exclude owner names,
hostname/IP, raw provider objects, credentials, logs and exception messages. Node snapshots contain at most
sixteen unique workloads sorted by key. List pagination never enumerates beyond configuration.

A delivery key selects a single stage. Kubernetes restricts the daemon to named reads of stages and their
registry sources in one fixed namespace. A verified, current source and a Ready stage at the same revision
yield `ready` with `manifest_digest`. A write hold on that exact attempted revision yields `locked` with
the verified digest. Other incomplete states are `pending` without a digest. This method neither lists stages
nor exposes a provider message. Application health remains a separate check.

Fleet is a read-only consumer.

`ReleaseTarget` carries source SHA, immutable physical image digest, UUID4 release request identity and an
optional positive Kubernetes generation. `ReleaseStatus.desired` is the trusted configured target;
`actual` is populated only after running-image physical digest and build provenance match the observed
release evidence. Labels, annotations, Pod spec image or a desired commit alone are insufficient. If that
proof fails, `actual` is null and the status cannot be ready. No unavailable generation is replaced with zero.

Release state, process state, work admission and application health are separate observations. A running
process may be frozen, degraded or have unknown business operations. Unsupported adapter capabilities
are explicit; an omitted optional counter means unknown/unsupported, not zero. `missing` means an expected
object/target is absent; `unknown` means a read or verification failed. `observed_at` records the attempted
observation, including missing/unknown results. Consumers compute staleness separately; an authenticated
HTTP response or signed Fleet receipt does not prove that the observations are current or healthy.

The Go service ([runtime status](../../platform/go/status/README.md), on [go-service](../../packages/go-service/README.md))
answers through handlers generated from the IDL's HTTP bindings and decodes each request strictly. The shared wire codec
checks every value rule before an answer leaves it. Deploy's reader and Fleet decode strictly; the observer's client
keeps no unrecognized field. Cross-field invariants (matching names/keys, uniqueness, desired/actual evidence,
generation and freshness) are semantic checks of the adapter/consumer, in addition to the schema's shape/bounds.
Synthetic fixtures cover a verified ready release, absent actual evidence with unknown generation, and an explicitly
missing workload.

Fleet embeds `NodeStatus` in `HostReport` rather than copying release acknowledgement fields. One Go program and
image, `platform`, contains both the status daemon and the bounded observer, which run as separate Kubernetes
workloads. The observer is a five-minute CronJob with `Forbid` concurrency and independent state storage; neither
component installs application executables on the host.
If k3s cannot run it, Fleet marks the absent/stale observation; it cannot infer fresh system daemon state.
Newsletter remains a separate image and adapter. Adding a workload requires a bounded configuration entry and adapter, not a new
protocol or a daemon import of that application's implementation.

## Protocol errors

All errors use the existing Google HTTP `google.rpc.Status` shape with one `google.rpc.ErrorInfo`.
The domain is the stable contract identity `platform.ziyixi.science`, regardless of the configured
deployment hostname. The reason is the generated enum value name without its prefix. Generic transport
failures reuse [`CommonReason`](../../proto/common/errors/v1/errors.proto): `BAD_REQUEST`, `NOT_FOUND`,
`METHOD_NOT_ALLOWED` (HTTP 405), `INTERNAL`, `UNAVAILABLE`, `UNAUTHORIZED`, and configuration failures.
Handlers do not maintain a second private error envelope. Unexpected bugs are `INTERNAL`; only a failed
dependency is retryable `UNAVAILABLE`.

Domain reasons come from [`ErrorReason`](../../proto/platform/runtime/v1/errors.proto):

| Reason | Google code | Meaning |
| --- | --- | --- |
| `WORKLOAD_NOT_FOUND` | `NOT_FOUND` | The stable alias is not configured; no provider discovery follows |
