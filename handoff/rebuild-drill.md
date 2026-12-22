# The rebuild drill: every app back from the second copies

Branch: claude/project-thread-sd7xit
Status: in-progress
Updated: 2026-12-22
Area: rebuild, backup, storage

## Goal

Suppose the VPS and the Cloudflare account are gone. With only Dropbox and the two repositories, every app comes back in
an isolated account with its data complete, and works. Synthetic data only; production is never read or written.

## Done

- `//tools/rebuild-drill:drill` runs every Worker in one local account against a loopback Dropbox: fill, back up, delete
  the account, start a new one, connect Dropbox, compare every row. How it works and how to run one app:
  [README](../tools/rebuild-drill/README.md). Money is in it and comes back (42 rows, 41 minutes after Dropbox).

## Remaining

1. The other apps, in groups that each fix the gaps they find: apps on `packages/backup-kit`'s `storeHost` (books, piano,
   api, traces, money); home, personal-mcp, mailsort, watch; the D1 apps (links, tasks, todofy, model-router); mail-hero and
   recall; the VPS services and the code backup; Storage's own state.
2. Known gaps: Storage's own state has no copy outside Cloudflare; `storeHost` stops waiting for a copy after an hour,
   and Dropbox is connected later than that; Todofy and Mail Hero do not pull their copies back; Recall's archive has no
   way back into the Worker.
3. Correct `docs/rebuild.md`, `docs/backup-second-copies.md` and the apps' own runbooks to what the drill proved.
4. The whole drill with every app, then merge.

## Checks

- `//tools/rebuild-drill:check`, `//tools/service-kit:check` and `//links/faults:check` passed locally on 2026-12-22.
