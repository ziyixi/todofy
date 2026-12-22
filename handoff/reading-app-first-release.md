# The reading app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: books, books-convert, platform, storage, dashboard
Check: owner: none; an agent records the login application and the namespace, and adds a real book

## Remaining

1. The first deploy waits for the buckets `books-backups` and `books-files` and for the login application, which Infra
   auto apply creates after the first reconcile that misses them.
2. Record the login application's audience and the namespace of `BooksState`, as the money app's first release did:
   `config/resources.toml`, `infra/ids.tf`, `books/wrangler.toml`, `books/deploy/deploy-vars.mjs` (guard `'strict'`), and
   take `books` out of `FIRST_DEPLOY_PENDING` in `tools/service-catalog/inventory.py`.
3. Apply `platform/flux/releases` once, so that Flux follows the new service
   ([Flux](../platform/flux/README.md)). Until then a book waits on the shelf, and Home says `conversion_stuck` after
   two hours.
4. Add a real book on the live page, read it on a phone and a computer, and find a mark of the one on the other.

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
- Next steps: reading without a network, the assistant's read-only tools, and scanned books through the Model Router.
