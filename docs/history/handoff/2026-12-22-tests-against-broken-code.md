# Tests that notice broken code

Branch: claude/project-thread-o908km
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The code was broken on purpose in local copies, never in a commit, to see whether a test fails. Where a fault that
matters went unnoticed, a test was added or sharpened. What turned out to be wrong in the code itself is fixed, each
with its test; the commits say what no test had noticed.

## What the services do differently

- **Model Router**: AwaitTurn compares the conversation's owner before it joins a running check, so no app gets another
  app's result.
- **Program access (`api`)**: an app's answer that stops halfway ends after the same minute as a silent app.
- **Backups of the Workers (`backup-kit`, `backup-copy`)**: a new store whose `latest.json` cannot be read stays in
  maintenance with `backup_unreadable` instead of starting empty; a restore drill that compared nothing fails; a shared
  file that the daily check found gone from the second copy is copied again.
- **Storage and Recall**: a drill or read-back that could not run no longer clears an earlier finding. A second copy
  whose manifest names nothing fails its drill. A failed listing of the KV store's backups is an error and not "nothing
  new". The undo of a failed cleanup also takes back the object whose move was never answered.
- **KV store**: a large value's file is checked against its hash whenever it is read, and a damaged one is fetched or put
  again; a restore fails on an hourly delta it cannot parse, and forgets values that no row named.
- **Jobs (`worker-jobs`)**: slots that are due wait for the slot under way, so the Alarm does not fire every second.
- **Mail Hero**: after a rebuild on a new account, the old account's snapshots in the second copy are held for the whole
  60 days; before, the hold ended once the new account had two weeks of its own.
- **Tasks**: a device saved or removed while a reminder is being pushed stays saved or removed.

## After release

Nothing to do by hand. A drill that now reports `verification_failed` or `manifest_invalid` for a backup without any
table or file is a real finding, not a regression.

## Left

This covers about half of the critical paths (login, backup, retention, delivery, jobs). Budgets, the release tools and
the remaining apps have not been gone through this way yet.
