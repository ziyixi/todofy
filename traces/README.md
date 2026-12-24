# 请求追踪

The Worker `traces` keeps which services one request went through, how long each step took and what failed. The formats
are OpenTelemetry's: every service sends its spans, and this Worker keeps the few fields a timeline needs. The owner
reads them in Home (个人控制台); the Worker has no page of its own.

| Read | For |
| --- | --- |
| [docs/storage.md](docs/storage.md) | What is stored, the archive, backup, second copy, drill and restore, size and cost |
| [AGENTS.md](AGENTS.md) | Rules for a change here |
| [proto/traces/query/v2](../proto/traces/query/v2/traces_query_service.proto) | What Home may ask |
| [app.toml](app.toml) | Its place in the catalog: Home's status, release, platform capabilities |

## How a span gets here

1. **A Worker** has its spans made by the Workers runtime (`[observability.traces]` in its `wrangler.toml`), one trace
   across service bindings and Durable Objects. After the run Cloudflare sends them, as OTLP JSON, to the account's
   Observability destination `traces`: `POST https://traces.<zone>/v1/traces` with the exporters' bearer token. Every
   Worker still has this off (`enabled = false`), until the account has that destination; the VPS services already send.
2. **A VPS service** uses the official OpenTelemetry SDK and sends the same to the same address.
3. This Worker checks the token, keeps the fields named in `worker/src/otlp.ts` and hands them to its one Durable
   Object.

No service waits for any of this. When this Worker is down, slow or gone, its callers answer as before and only the
traces of that time are missing.

An alarm, a queue or a retry starts a new trace. The steps an app names carry its own opaque IDs (a mail, an event, a
batch), and traces that share one are shown as one piece of work.
A line of the list and what it opens are the same: a request in whose own service no step is named, or whose failure no
such step reports, is drawn as itself with the steps it caused inside it.

## Layout

| Path | Holds |
| --- | --- |
| `worker/src/ingest.ts`, `otlp.ts` | The one public route, and the allow-list that reads an export |
| `worker/src/state.ts`, `store.ts`, `rows.ts` | The Durable Object, its tables and the rows an export becomes |
| `worker/src/archive.ts`, `backup.ts` | The day files, the daily backup of their index, the restore |
| `worker/src/query.ts`, `count.ts`, `work.ts`, `service.ts` | `traces.query.v2` for Home |
| `worker/src/ops-status.ts`, `ops.ts` | The status Home shows |
| `worker/test/` | Node tests, and `runtime/`: the built Worker and its object in workerd |
| `faults/` | What it answers while Storage, R2 or its own machine fails |
| `deploy/` | The deploy variables' guard and the bundle size check |

## The exporters' token

It is derived from the Fleet report key, which the release and the VPS already hold
([trace-export.mjs](../tools/cloud-config/trace-export.mjs)), so there is no secret of its own to keep. The Worker holds
only its digest. The release also registers the destination, which no Terraform resource manages: it prints
`TRACE_DESTINATION_CREATED` or `_UPDATED`, and `TRACE_DESTINATION_REFUSED` when the deploy token has no Workers
Observability Write permission.

## Checks

`bazel test //traces:check`: type checks, lint, unit, workerd and fault tests, the deploy guard and the bundle size.
Every span in a test is invented.
