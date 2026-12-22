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

- Until a service turns tracing on, the store is empty. The three signals about its exports (none can be verified, none
  arrives any more, a closed day waits for the archive) come with the first service that sends, together with their
  rules in the private ops policy.
- The first daily backup (01:17 UTC) and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and
  the app in Storage's next monthly drill. Watch's next drill also reads its shared files for the first time.
