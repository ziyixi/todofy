# The trace store after its first release

Branch: none
Status: follow-up
Updated: 2026-12-24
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
2. Then turn the export on. No old commit can be reverted for it (it was squashed with other work, and later apps were
   written switched off), so it is a change of its own, in this order:
   1. Find every place: `git grep -l "Off until the account has that destination"`, here and in the private repository,
      names the `wrangler.toml` of each Worker with the plugin `tracing` (Todofy has two) and
      `tools/new-app/template/wrangler.toml.tmpl`.
   2. In each, replace that comment and `enabled = false` below `[observability.traces]` with these three lines, and
      leave the rest of the block:

      ```toml
      enabled = true
      destinations = ["traces"]
      persist = false
      ```

      `traces/wrangler.toml` stays as it is: the store's own traces are off for good.
   3. In the same change, make `allowed` in `span_export_problem` (`tools/service-catalog/service_check.py`) only
      `(wanted,)`, take out the comment above it, and add a case to `tests/test_service_check.py` beside it that refuses
      `enabled = false`. From then on each app's build names a Worker that was missed; until then nothing does.
   4. The private repository goes first: today's check takes both forms, so its change passes alone. The public pull
      request then pins it, because the new check refuses an older pin.
   5. Take the sentences about the switch out of `packages/tracing/README.md` and `traces/README.md` ("How a span gets
      here"), and run `bazel test //tools/service-catalog/... //tools/new-app/...` and one app's `:check`; CI builds the
      others. The search of 1 finds only this file any more.

   Every Worker is released by it and sends its spans from then on. One run that serves two pieces of work (Todofy's
   Alarm with a backup and a mail) is then drawn as one (`traces/worker/src/work.ts`); look at a few on the page before
   deciding whether that is worth a change.

## After release

- The services on the VPS send to the store themselves and wait for neither step above. Still to be seen on the page: the
  platform's daily backup (11:20 UTC), the Codex gateway, and one edition of the Newsletter from its first step to its
  mail.
- The first daily backup (01:17 UTC) and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and
  the app in Storage's next monthly drill. Watch's next drill also reads its shared files for the first time.
