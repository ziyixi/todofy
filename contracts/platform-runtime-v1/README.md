# Personal-cloud runtime v1

The `platform.runtime.v1` API observes explicitly configured workloads independently of their business code. Source:
[`runtime.proto`](../../proto/platform/runtime/v1/runtime.proto) and
[`runtime_service.proto`](../../proto/platform/runtime/v1/runtime_service.proto). The generated
[`JSON Schema`](platform-runtime-v1.schema.json) publishes one `$defs` entry per message. Generated Python
and TypeScript types are the application contract; do not maintain competing dictionaries or DTOs.

| Method | HTTP | Response |
| --- | --- | --- |
| `GetNodeStatus` | `GET /api/v1/nodeStatus` | `NodeStatus` singleton |
| `ListWorkloads` | `GET /api/v1/workloads?page_size=16` | `ListWorkloadsResponse` |
| `GetWorkload` | `GET /api/v1/workloads/{workload_key}` | `WorkloadStatus` |

The IDL still declares `CreateRelease`, `GetRelease`, `ResumeRelease`, `SetHostIntent`, `StartHostConverge` and
`GetNodeStatus`'s `host` view. [Flux](../../platform/flux/README.md) releases the workloads now: the daemon serves none of
them, nothing calls them, and a later change removes them.

Read-only node/workload observations are restricted to the private node/observer path. The API never accepts shell
commands, YAML, paths, URLs, namespaces, provider object names, mutable tags or image repositories. Configuration maps
public aliases to reviewed private adapters.
Unknown resources return standard `google.rpc.Status`/`NOT_FOUND`; malformed names/body values are
`INVALID_ARGUMENT`. Requests and replies are generated snake_case wire JSON. They exclude owner names,
hostname/IP, raw provider objects, credentials, logs and exception messages. Node snapshots contain at most
sixteen unique workloads sorted by key. List pagination never enumerates beyond configuration.

Fleet is a read-only consumer, not an alternative deployment surface. `NodeStatus.current_release` is always absent.
`NodeStatus.ops_channel` is `invalid` when the daemon refused its operations settings at startup and serves
with that channel off; it is absent otherwise.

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

The Python service creates generated dataclasses and serializes with
`ziyixi_proto.wire_json.to_wire`; route metadata comes from generated `runtime_service_pb.HTTP_BINDINGS`,
with bounded request matching/decoding in shared `http_routes`. Its `decode_json_body` rejects duplicate
JSON keys at any depth before `decode_request` maps the generated HTTP body/path/query fields. Errors use shared `rpc_status`, the Python
twin of the existing TypeScript Google RPC transport. Before returning it verifies its complete response through the shared
strict codec. Consumers use `from_wire(..., strict=True)` and retain no unrecognized fields. Cross-field
invariants (matching names/keys, uniqueness, desired/actual evidence, generation and freshness) are semantic
checks of the adapter/consumer, in addition to the schema's shape/bounds. Synthetic fixtures cover a verified
ready release, absent actual evidence with unknown generation, and an explicitly missing workload.

Fleet embeds `NodeStatus` in `HostReport` rather than copying release acknowledgement fields. The independent
`platform` Python package and image contain both the status daemon and bounded observer as Kubernetes
container workloads. The observer is a five-minute CronJob with `Forbid` concurrency and independent
state storage; neither component installs application executables or Python dependencies on the host.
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

The other reasons belong to the retired release methods.
