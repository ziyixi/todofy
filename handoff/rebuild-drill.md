# The rebuild drill: live verification and real-backup follow-up

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: rebuild, backup, storage
Check: owner: decide when to run a real-backup cross-account drill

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

## Verified live

The first scheduled backups with a second copy, read on Home on 2026-12-24 at 10:00Z. Each second copy is of the backup
named here, no app reports a backup signal, and Home lists no backup as too old or failed.

| App | Backup (UTC, 12-24) | Second copy |
| --- | --- | --- |
| traces | 01:17:03 | 01:17:05 |
| api | 07:19:01 | 07:19:03 |
| books | 07:29:03 | 07:29:20 |
| flows (its first) | 07:37:01 | 07:37:02 |
| piano | 08:11:02 | 08:11:04 |
| memory | 08:37:01 | 08:37:03 |

## Remaining (owner-dependent)

Run a rebuild from the real backups when desired. It needs the owner's Cloudflare sign-in; nothing real was read so far.
