# Request tracing: the trace store

Branch: claude/project-thread-7spo8q
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: traces, storage, dashboard, infra

## Done

- The owner approved request tracing for every service on 2026-12-22, with a daily backup, a second copy, a monthly
  drill and an archive of older days kept for a year.
- The Worker `traces` receives OpenTelemetry exports, keeps the fields named in an allow-list, archives each closed day,
  backs itself up and restores itself ([README](../../../traces/README.md), [storage](../../../traces/docs/storage.md)).
- `backup-kit` and `backup-copy` know files many backups share (`evidence/`), as Watch's backups already wrote them;
  Storage's monthly drill now checks those files too, Watch's included.
- The release derives the exporters' token from the Fleet report key and registers the account's export destination
  `traces` itself ([trace-export](../../../tools/cloud-config/trace-export.mjs)).
- Home's page 请求 came in the same change ([its handoff](2026-12-22-requests-page.md)).
- Nothing sends to it yet: no `wrangler.toml` turns tracing on.

## Next branches

- Tracing as a plugin of the shared service framework, once its first interface is on `main`: `packages/tracing` for the
  Workers, thin packages on the official SDKs for the VPS services, `[observability.traces]` generated for each app that
  names the plugin, and the destination registered by a new account's bootstrap before the first such Worker.
- What is left after the first release: [handoff](../../../handoff/trace-store-first-release.md).

## Evidence

- The real mail chain ran in Miniflare with the runtime's own exporter: one forwarded mail through both apps came back as
  one piece of work, and a store that answered errors or never answered changed neither results nor timing.
- `bazel test //traces:check` runs the built Worker in workerd: an export, the archive, a day brought back, the backup,
  the second copy and a restore into an empty object.
