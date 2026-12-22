# Rate limits after Storage's write queue

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: storage, backup
Check: owner: after three mornings, confirm on Storage's console that Dropbox refused at most three writes a day

- The queue ([Storage README](../storage/README.md#write-queue)) should end the rate limits that nightly copies caused
  each other. The target is at most three a day, over 2026-12-23, 12-24 and 12-25 after 11:45 UTC.
- Read Storage's newest provider error with its time on the console, and the counts of `storage_writes_paused` and
  `storage_write_refused` in its logs. Do not start a backup, a scan or a restore check to provoke traffic.
- More than three a day means a writer outside the line: compare the times with the application key's own writes before
  changing anything, and leave that path as it is.
- The next complete copies of the VPS, the KV store and the private applications must also be there, with their usual
  duration. On 2026-12-22 a copy of thousands of small files took more than five times as long, because each file waited
  for a commit of its own; files that wait together have shared one commit since. It should be back near its usual time.
- Mail Hero's bucket backup keeps each mail file once since 2026-12-22. Its next daily snapshot (04:17 UTC) must be
  complete, its second copy after it too, and the bucket must no longer grow by a whole set of mail files a day: read
  the backup and second copy times on Home and the bucket's size on Home's usage page.
