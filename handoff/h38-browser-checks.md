# Investigate browser test teardown and navigation

Branch: codex/h38-browser-checks
Status: in-progress
Updated: 2026-12-23

## Done

Two original browser tests failed during a local application suite and passed unchanged on a later run.
The planning route tried to read a disposed response. An upcoming board reload was interrupted.

## Remaining

Use the existing synthetic browser checks to reproduce the failures on this base. Change only test fixtures
where the evidence establishes the cause and preserve the original user-facing assertions.

## Merge order

Independent of the recovery changes.

## Evidence

Local repeat checks pending.

## After release

No production operation is involved.
