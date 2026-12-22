# The reading app after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: books, books-convert, platform, storage, dashboard
Check: owner: none; an agent records the login application and the namespace, and adds a real book

## Remaining

1. The buckets, the owner's login application and the converter's are made and recorded; the service is in Flux.
2. After the first release, record the namespace of `BooksState` in `config/resources.toml` from the release receipt, as
   the money app did, and take `books` out of `FIRST_DEPLOY_PENDING` in `tools/service-catalog/inventory.py`.
3. Add a real book on the live page, read it on a phone and a computer, and find a mark of the one on the other.

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
- Next steps: reading without a network, the assistant's read-only tools, and scanned books through the Model Router.
