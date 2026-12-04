# Home reads a full page of infrastructure commits

Branch: claude/project-thread-ahgvcp
Status: merged
Archived: 2026-12-04

## Done

- The ops brief's `infra_changes` stayed `unavailable` with no entries after the read token was configured: every read
  of `.github/workflows` answered about 330 KiB (each listed commit carries its whole message, and a squash merge's is
  its pull request's description), over the 256 KiB bound, so it failed as `too_large`. Because a failed read did not
  move the path's turn, the same path was asked again after each backoff and the other three were never read.
- The commits read is bounded at 2 MiB (`CHANGES_MAX_RESPONSE_BYTES`), and the Actions runs read at 1 MiB (a page of
  ten runs measured about 150 KiB, closer to its old bound than its comment said).
- Each path keeps its last try (`tried_at`); the next read is, of the paths not read for two hours, the one tried least
  recently, so a path whose reads keep failing waits behind the others. A stored document without tries reads as before.
- Each path also counts its own failed reads in a row (`failures`): the other paths' successes between its tries reset
  the shared count, so the list is `unavailable` from a path's second failure, as before the rotation (found in review).

## Evidence

- Measured with the Home token's permissions: the `.github/workflows` page was 337,590 bytes (median commit about
  6.4 KiB, largest about 96 KiB); Actions pages about 145 to 150 KiB.
- Unit tests: a full page of long squash messages over 330 KiB is read, and an Actions page over the old 256 KiB bound
  (it fails with the old bound); a path that keeps failing lets the other three be read and their merges listed, with
  the list `unavailable` from its second failure and `ok` once it reads again.

## After merge

- The merge deploys Home (and, as every dashboard deploy does, releases the pinned private sources). Within about two
  hours of ticks the brief's `infra_changes` lists recent merges and its status becomes `ok`.
- The Actions read (`github-actions.ts` `nextPath`) has the same turn rule; it is not failing now, so it is left as is.
