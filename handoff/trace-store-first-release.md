# The trace store after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: traces, storage, dashboard, newsletter, codex-gateway, platform, kv-store, books-convert
Check: owner: add Workers Observability Edit to the deploy token

## Done

- The store runs since its first release (2026-12-22): one route, 401 without the exporters' token, its namespace
  recorded in `config/resources.toml`.
- Seen on the page 请求追踪 (18:05 UTC): the KV store, the platform's report every five minutes, books being converted and
  the Newsletter's first requests.

## Remaining

1. Each release of the store, the one of 2026-12-22 22:22 UTC included, answers `TRACE_DESTINATION_REFUSED`: the deploy
   token has no account permission Workers Observability Edit
   ([token table](../tools/cloud-bootstrap/README.md#cloudflare-token-权限)), so the account has no destination
   `traces` yet, and Cloudflare refuses a Worker that names it. Once the token has the permission, release the store
   again and read `TRACE_DESTINATION_CREATED`.
2. Then turn the export on: in the `wrangler.toml` of every Worker with the plugin `tracing`, and in
   `tools/new-app/template/wrangler.toml.tmpl`, give `[observability.traces]` the values `enabled = true`,
   `destinations = ["traces"]` and `persist = false`, and take `{"enabled": False}` out of `span_export_problem` in
   `tools/service-catalog/service_check.py`. Each service sends its spans from its next release on. The store's own traces
   stay off for good.

## After release

- The services on the VPS send to the store themselves and wait for neither step above. Still to be seen on the page: the
  platform's daily backup (11:20 UTC), the Codex gateway, and one edition of the Newsletter from its first step to its
  mail.
- The first daily backup (01:17 UTC) and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and
  the app in Storage's next monthly drill. Watch's next drill also reads its shared files for the first time.
