# Books backup fault timing

Branch: codex/books-fault-time
Status: in-progress
Updated: 2026-12-23
Area: books

## Done

- Traced the daily backup registration, shared failure sequence and the separate runtime copy test.

## Remaining

- Reproduce the failure at the affected synthetic UTC time and isolate the Books fixture from the next scheduled job.
- Determine whether the runtime copy failure has the same cause. Keep every original retry and verification.

## Merge order

- Independent of the reader and production schedule.

## Evidence

- Verification pending using only invented books and local services.

## After release

- No production change is planned.
