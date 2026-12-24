# Storage's copy fault test blocks the copy's write, not any write

Branch: claude/project-thread-oqj00d
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

`resumes the same part after the copy bucket stops reading` blocked the next write into `STORAGE_BACKUPS`. Storage's own
first backup writes into the same bucket within about 50 ms of the VPS copy. On a slow runner the backup came second and
took the block; the copy then went through and the test waited in vain for its failure. The New account drill on main
was red for it.

## Changes

The test blocks the write of the copied part, by its key.

## Evidence

With the block set before Storage starts, so that the backup always meets it, the old test fails with the same message
as in CI and the new one passes. The Traces fault tests share the pattern, but there one alarm loop archives first and backs
up afterwards, so the order is fixed.
