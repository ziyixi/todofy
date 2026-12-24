# The rebuild drill: live verification and real-backup follow-up

Updated: 2026-12-24
Area: rebuild, backup, storage
Check: owner: decide when to run a real-backup cross-account drill

## Goal

Suppose the VPS and the Cloudflare account are gone. With only Dropbox and the two repositories, every app comes back in
an isolated account with its data complete, and works. Synthetic data only; production is never read or written.

## Done

All eight groups of the synthetic rebuild drill and the private repository's own are on `main`
([tools/rebuild-drill](../tools/rebuild-drill/README.md), [docs/rebuild.md](../docs/rebuild.md)). The first scheduled
backups with a second copy were read on Home on 2026-12-24, and no app reports a backup too old or failed.

## Remaining

Run a rebuild from the real backups when desired. It needs the owner's Cloudflare sign-in; nothing real was read so far.
