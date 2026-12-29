# The rebuild drill

`bazel test //tools/rebuild-drill:drill` loses the whole Cloudflare account and gets it back. It runs every app's
production bundle in one workerd, bound to one another as their `wrangler.toml` files say, over a clock the drill moves:

1. **The old account** lives a day. Each app gets invented data through its own interfaces, backs itself up, and Storage
   puts the second copies into a fake Dropbox.
   Before recording the old account, the bookshelf finishes its due file cleanup. The drill checks that only
   the current conversion's four files remain. Cleanup rows still take part in the comparison.
2. **The account ends.** Its databases, buckets and objects are deleted. The code and Dropbox are left.
3. **The new account** starts empty: the releases first, three hours later the owner connects Dropbox. From then on the
   drill does what [the runbook](../../docs/rebuild.md) tells a person, each step once, until every app serves again.
   Before the connection, Links must refuse an authenticated write with `RESTORE_RUNNING` and keep its D1 empty.
   Once restored, it redirects a path, shows the revision history, rejects a duplicate key and accepts a new edit.
   Todofy refuses early delivery while Storage is disconnected. The drill compares the two ledgers in both
   directions, replays a delivery and an owner decision, rejects a conflicting payload and delivers a new event.
4. **The comparison.** Every row of every D1 database and Durable Object and every R2 object of the old account must be in
   the new one. What does not come back is named in the app's file with the reason (`lost`): the columns that each account
   writes for itself, which rows may be missing (those that began after the copy, or that every account makes anew), or
   a whole table where neither says it. Anything else fails the drill. A table on that list that came back unchanged
   stands in the report (`cameBack`) and fails nothing: hourly counts and receipts kept for a day come back or not by
   the hour the drill started. Checks that alter a restored row run after the comparison (`afterSnapshot`). The account
   starts again from that same local storage.

Mail Hero checks the original files, attachments, frozen payloads and delivery states. Its loopback receiver
outlives the old account. It verifies that completed deliveries stay completed, two waiting events arrive
once each after the test resumes their target, and a new message gets its own event.
The two test accounts turn off Home's daily mail canary so that crossing 16:00 UTC cannot add an unplanned
letter. The receiver checks every event and both accounts still compare every row.
The old account advances a second at a time while its mail snapshot holds a 30-minute lease. Two ordinary
20-minute jumps could expire it while R2 is writing. Before resuming the target, the drill waits up to one
ten-minute maintenance cycle for the next phase to be repair. Each held delivery must then arrive within
the usual five minutes.

Newsletter and the platform backup job run on temporary disks. The drill tries to restore them before Dropbox is
connected, then verifies that the new disk can serve the recovered data and make the next backup.
Newsletter stops its writer before the backup. The drill records all restored rows before restarting the engine,
so archive retries cannot change the comparison. It then verifies delivery, restart and the next backup.
Two synthetic Git repositories go through the daily code backup and its bundled restore script. Both cases
use the local Storage Worker with new test credentials on the second account. The VPS jobs use the machine clock
and the code backup uses the simulated clock. The comparison adjusts machine timestamps for `SERVICE_TEST_TIME`.
Reported ages include the time the simulation advances.

Storage recovers its quota, tiers, historical usage and a trashed batch from its independent copy. The drill
checks the original connection time after the new account can serve reads, rejects old application keys and
exercises read-only, append and read/write access with new ones. Storage row samples stay out of the report.
The local host mirror is counted separately when its source program participates.

Recall connects its own simulated Dropbox app folder on the same loopback hosts. It reads the archive directly.
The drill compares all prior feed changes by digest, checks search in two languages, opens the text and picture,
checks that a deleted page stays deleted and rejects a token revoked after the last archive. It preserves visits
received before reconnection and verifies a new upload after the comparison. Reports omit Recall row samples.

Nothing leaves the machine: a request to a host that no fake answers is refused and logged. All data is invented.

Home still wakes the other services while its own database is unavailable. The drill checks the saved usage windows, that
a reminder the owner put away stays away, every ops item that was open at the copy by its number, and the availability of
each day before it.

`report.json` in the test's outputs says for each app which copy it came back from, how old that was, how long the owner
and the app needed (in the account's time) and what was gone. `old-account.log` and `new-account.log` hold the
Workers' synthetic logs.

Memory refuses a change with `RESTORE_RUNNING` until its copy is back. Then every memory has its revisions and its
state, the deleted one stays deleted, and a new one can be saved and found. Flows starts nothing before the restore,
although programs ask it to. Afterwards it shows the same runs, answers a repeated request with the run it already made,
keeps the paused flow paused and polls again once the owner resumes it. Its one link goes through the bookshelf and
Tasks, whose rows are compared like all others.

Mailsort keeps its labels and prompt and sorts another message without repeating writes. Watch keeps
the paused page and acknowledged change and processes the next change. The assistant checks both schedule
text and channel, updates an earlier checkpoint, subscribes again and receives the new event exactly once.

## Files

- `src/drill.test.ts`: the phases and the comparison. `REBUILD_ONLY=money,links` (`--test_env`) looks at these apps only.
  `REBUILD_WORKERS=storage,home,money` limits the Workers started. Keep Storage and, for Worker apps, Home.
  `SERVICE_TEST_TIME=19:30` lets the old account begin at that time (UTC): the new one then starts at 22:30 and passes
  midnight, with its daily chores, before Dropbox is connected. `19:30+45d` is 45 days later; every week the
  [New account drill](../../docs/ci-cd.md#the-new-account-drill) runs this at six times. The recorded connection time
  must fall within the callback window on each account. The Worker shim applies the initial clock offset once.
- `src/cloud.ts` runs the account, `src/dropbox.ts` answers as Dropbox, `src/outside.ts` routes each synthetic origin
  to its loopback services and `src/state.ts` reads what an account holds.
- `defs.bzl`: `rebuild_drill`, the drill over a list of Workers and app files. The private repository runs it with the
  account here (`:account`) and its own Workers and apps beside it, which import the drill as
  `@ziyixi/service-test/rebuild-drill` (`testing/index.ts`).
- `src/vps.ts` starts local programs and derives Storage keys from the two synthetic report keys.
- `apps/<app>.ts`: one app (`AppRebuild` in `src/account.ts`): how its data gets in, what reaches the new account before
  Dropbox is connected (`early`: a device that syncs, a daily hand-over), the owner's step, what shows that it works, and
  what may be lost.

A new app with data adds its file in `apps/` and its Worker or VPS program in `BUILD.bazel`. The platform completeness
check ([service catalog](../../docs/service-catalog.md#what-the-check-compares)) fails for a public app with a second copy
that has no file here or does not run here.
