# The rebuild drill: live verification and real-backup follow-up

Branch: none
Status: follow-up
Updated: 2026-12-23
Area: rebuild, backup, storage
Check: owner: inspect live second copies in Home after the next scheduled runs and decide when to run a real-backup cross-account drill

## Goal

Suppose the VPS and the Cloudflare account are gone. With only Dropbox and the two repositories, every app comes back in
an isolated account with its data complete, and works. Synthetic data only; production is never read or written.

## Done

All eight synthetic rebuild-drill groups and the private repository's matching rebuild drill are implemented and merged
on `main` (see [docs/rebuild.md](../docs/rebuild.md), [docs/backup-second-copies.md](../docs/backup-second-copies.md),
[tools/rebuild-drill/README.md](../tools/rebuild-drill/README.md), and the earlier archive
[2026-12-22-rebuild-drill-first-apps.md](../docs/history/handoff/2026-12-22-rebuild-drill-first-apps.md)):

- VPS services (`kv-store`, `newsletter`, `code-backup`) in `//tools/rebuild-drill:drill` and installer wait for Storage.
- Mail Hero, Recall, Links (`d1StoreHost`), Tasks, Todofy, Home, Mailsort, Personal MCP, Watch, and Storage self-restore
  from their second copies (or Dropbox archive) while holding writes on an empty store.
- Shared `rebuild_drill` macro and `@ziyixi/service-test/rebuild-drill` interface, plus the private repository's own
  synthetic rebuild drill.
- Updated `docs/rebuild.md` and `docs/backup-second-copies.md` to match what the drills proved.

## Remaining (owner-dependent)

1. Inspect the first scheduled backups and second copies of `api`, `books`, `piano`, `traces`, and newly-enabled second
   copies on live Home after 2026-12-23 08:30 UTC.
2. Run a rebuild from the real backups when desired. It needs the owner's Cloudflare sign-in; nothing real was read so far.
