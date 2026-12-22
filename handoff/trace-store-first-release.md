# The trace store after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: traces, storage, dashboard
Check: owner: none; an agent records the namespace and reads the release's destination code

## Remaining

1. After the first deploy, record the namespace of `TracesState` as `traces-state` in `config/resources.toml` and take
   `traces` out of `FIRST_DEPLOY_PENDING` in `tools/service-catalog/inventory.py`.
2. Read the release's code: `TRACE_DESTINATION_CREATED` is done; `TRACE_DESTINATION_REFUSED` means the deploy token needs
   the account permission Workers Observability Edit
   ([token table](../tools/cloud-bootstrap/README.md#cloudflare-token-权限)). No app may name the destination before it
   exists.

## After release

- Until a service turns tracing on, the store is empty and its status quiet: `ingest_silent` counts from the first
  export.
- The first daily backup (01:17 UTC) and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and
  the app in Storage's next monthly drill. Watch's next drill also reads its shared files for the first time.
