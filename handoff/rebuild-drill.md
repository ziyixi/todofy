# The rebuild drill: every app back from the second copies

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: rebuild, backup, storage
Check: owner: none; the work paused at the owner's word and goes on when the coordinator says so

## Goal

Suppose the VPS and the Cloudflare account are gone. With only Dropbox and the two repositories, every app comes back in
an isolated account with its data complete, and works. Synthetic data only; production is never read or written.

## Done

[The archive](../docs/history/handoff/2026-12-22-rebuild-drill-first-apps.md): the drill itself
([README](../tools/rebuild-drill/README.md)), and Books, Piano, Programs (`api`), Traces and Money in it.

## The unfinished groups

Commit `5bfde9c0`, in the pull request of the branch `claude/project-thread-sd7xit`, keeps each group's own branch
reachable as a parent; none of their files is merged. Take one up with `git fetch origin 5bfde9c0d933a8575a776030986da78dea5e7f87`
and `git checkout -b <name> <commit>`, merge main, run the checks of the apps it touches, and merge the drill's files
(`tools/rebuild-drill/BUILD.bazel`, `README.md`, `src/`) by hand: every group extended them.

| Commit | What it holds | State |
| --- | --- | --- |
| `c96ef2e3` | The VPS: KV store, Newsletter's database and the code backup in the drill; the installer waits for Storage instead of ending when Dropbox is not connected yet; Fleet takes a new disk's observer at once | complete but for a last look; run its checks |
| `aa2b0bf7` | Mail Hero takes its mail back from Dropbox by itself before it accepts any | complete; run its checks |
| `9ee710b4` | Recall, on top of it: takes its archive back into an empty store and keeps the archive's `feed_id`, without which it refuses its own Dropbox folder | not tested |
| `2b7fee9f` | `d1StoreHost`: a D1 database that restores itself; Links uses it and lost its owner tool | complete; run its checks |
| `1daad358` | Tasks, on top of it | not tested; Todofy is not begun |
| `76ae7a72` | Home, Mailsort, Personal MCP and Watch hold writes until their restore | not tested |
| `a2a9269a` | Storage's own state gets a second copy in Dropbox, without its credentials | not tested as a whole |
| `12eb63e0` | Another repository can run the drill with its own apps (`rebuild_drill` in `defs.bzl`) | not merged with the others; `TEMP_WORKERS` in `src/drill.test.ts` was for a quick look and goes |

## Remaining

1. Merge the three complete groups, then finish the others.
2. The whole drill with every app in it at once, then the table: copy used, rows, minutes, what is lost.
3. Correct `docs/rebuild.md` (data recovery) and `docs/backup-second-copies.md` to what the drill proved.
4. Look at the first backups and second copies of api, books, piano and traces after 2026-12-23 08:30 UTC.
5. A rebuild from the real backups. It needs the owner's Cloudflare sign-in; nothing real was read so far.
