# Request tracing as a plugin, for every service on the framework

Branch: claude/project-thread-7spo8q
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: traces, dashboard, links, fleet, recall, storage, mail-hero, mailsort, todofy, watch, tasks, personal-mcp, model-router, money, newsletter-console, ui, kv-store, service-kit

## Done

- `packages/tracing` (Workers) and `packages/go-tracing` (Go) are the plugin `tracing` of the service framework; an app
  brings it in with `plugins = […]` and `[plugins.tracing]`. It has no proto package: spans are OTLP and their context
  is the W3C `traceparent` header.
- A Worker's release does not build unless `[observability.traces]` sends its spans to our own store and nowhere else.
  That is a new kind of need, `span_export`, in `service_check.py`.
- Every Worker that is on the framework turns it on: Links, Fleet, Recall, Storage, Mail Hero, Mailsort, Todofy (the core
  and its gateway), Watch, Tasks, Personal MCP, the Model Router, Money, the newsletter console, the component site and
  Home.
  Mail Hero's logs stay off as before; `[observability] enabled` is the logs alone.
- The trace store does not trace itself: each of its spans would be one more export.
- The steps of a daily backup are one piece of work: `packages/backup-kit` takes an `around` for its steps, and Links,
  Storage, Money and Personal MCP pass it the tracing. The kit itself knows nothing of tracing.
- The trace store waits at most 30 seconds for its bucket: one that never answered held every archive and backup.
- The KV store records its requests, its calls to Storage and its jobs; the tries of one slot belong together. It derives
  the store's token from the Fleet report key it already holds, so nothing new is kept on the VPS.
- Fault tests (`kv-store/faults/tracing`): with the store silent or down, reads, writes, a backup and a stop go on as
  before, and an export holds no key and no digest.
- A new account registers the destination before its first release (`tools/cloud-bootstrap/trace_destination.py`).

## Left for each service's own conversion

- The website and its relay, the newsletter, the platform service and the Codex gateway add the plugin with their
  change to the framework. `packages/py-tracing` is ready for the Python ones; a VPS service without the Fleet report
  key needs the store's token from its deployment.
- The private application is not connected (owner, 2026-12-22).

## After release

1. Home's page 请求追踪 shows each of these services within a minute of a request to it.
2. Links' next daily backup (05:25 UTC) shows as one piece of work with the steps `backup.export` and `backup.finish`.
