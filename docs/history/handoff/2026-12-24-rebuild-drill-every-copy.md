# Every second copy comes back in the rebuild drill

Branch: claude/project-thread-oqj00d
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

- Memory and Flows have second copies but were not in the [rebuild drill](../../../tools/rebuild-drill/README.md), although the
  documents said that it covers every app. Nothing noticed an app that the drill leaves out.
- The drill excused whole tables. A lost ops item, a reminder that came back after the owner put it away, or a lost
  count of days long past would have passed.
- No document told what the drill had proved: how old each copy was, what came back and what did not.

## Changes

- `apps/memory.ts` and `apps/flows.ts`, with their Workers in the account.
- An excuse may name the columns that change, the rows that may go, and what a restored row must show; the rest is
  compared. Home, Storage and Flows use it.
- The report tells which row has no excuse, not only the table.
- The platform completeness check asks each public app with a second copy for its file in the drill and its place in the
  drill's `BUILD.bazel`; where several apps share one backup job the file must name the app.
- The results are in [rebuild-verification.md](../../rebuild-verification.md).

## Evidence

- The whole drill ran once from each hour of the day (12 minutes past): 20 parts back each time, no row unexplained.
  Synthetic data only. The run from 21:12 first showed that Storage's count of an earlier day may grow after the copy
  (a backup that ran over midnight); that is named now, and the run from that hour passes.
- On the main of that day the new check reports exactly Flows and Memory.

## Left open

- A run on the real backups needs the owner's Cloudflare login on the Mac and the owner's yes.
- The drill is not a real empty account or a real new server; both rows stay open in the verification page.
