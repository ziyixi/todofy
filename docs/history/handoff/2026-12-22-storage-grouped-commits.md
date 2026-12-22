# One Dropbox commit for the files that wait together

Branch: claude/project-thread-lgfysl
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The first night with Storage's write queue ([its handoff](2026-12-22-storage-write-queue.md)) had no rate limit and no
failed write, but a private application's copy of thousands of small files took more than 30 minutes instead of about
seven: each file waited for a commit of its own, and the line runs one commit at a time.

## Done

- `storage/worker/src/dropbox.ts`: a file that waits in the line sends its bytes in a closed upload session first, which
  takes no lock. Only its commit waits.
- `storage/worker/src/write-queue.ts` (`GroupedCommits`): the files and batches that wait at the same time share one
  turn and one `finish_batch_v2` of up to 100 files. Each file gets its own answer, the same one `files/upload` gave; a
  commit that Dropbox refuses as a whole gives every file in it the retryable answer
  ([Storage README](../../../storage/README.md#write-queue)).
- While Dropbox asks every write to wait longer than one may, a single file is refused before its bytes are sent.
- An application key's writes still skip the line, with the same requests and answers as before the queue.

## Evidence

- Storage's unit, workerd, fault, type and lint targets pass locally. In the workerd test 36 writes that start together
  land in fewer than 12 commits, one at a time, with nothing refused; before, they took 36.
- The recorded session of an application key is unchanged, also while the line waits.
- A caller that hangs up while its files wait with another's does not end the commit for the other one.

## After release

- The next copies of small files must be back near their usual time: `handoff/storage-write-queue-nights.md`.
- No migration, setting or secret changes.
