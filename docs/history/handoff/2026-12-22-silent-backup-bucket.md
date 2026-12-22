# A backup bucket that never answers

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

A Durable Object runs one alarm at a time. When a call of its backup bucket never answered, the alarm waited until the
platform ended it 15 minutes later, again and again, and nothing else that object does ran meanwhile. Home, Tasks,
Personal MCP, Watch, Books and Traces each had a limit of their own; Links, Money, Mailsort, Model Router and Storage had
none. The shared backup test, with a bucket that hangs once, failed for Links, Money and Model Router.

## Done

- `@ziyixi/backup-kit` gives up a call of the bucket after 30 seconds at its four entries (the job, the check, the restore
  and its steps), and `@ziyixi/backup-copy` when it reads the bucket: every app with the plugin has the limit. An app that
  reads the bucket itself wraps it in `limitedBucket` (Model Router's drill).
- The limits of Home, Tasks, Personal MCP, Todofy and Watch for that bucket are deleted. Books and Traces keep theirs: their own
  code reads the bucket too.
- `backup-copy` uses `limited` and `within` of `@ziyixi/worker-kit` instead of a second copy of them.
- `backupFaults` lets the bucket fail once and then hang, in the place of failing twice, so the tests take no longer.
  Mailsort runs them now.
- The type check of both packages with the browser's library is deleted: no Worker is compiled that way any more.

## After release

- The daily backups of Links, Money, Mailsort, Model Router and Storage end as before: no `backup_stale` on Home.
