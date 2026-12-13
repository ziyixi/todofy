# Update private submodule pin for the day index reader

Branch: claude/project-thread-cd7u0x
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Updated the `private` submodule pin to `460056f`: the private application reads the public filings day index in its
  new JSON layout and re-collects recent days it had judged missing, and an earlier report's isolated close mismatch
  no longer holds the weekly gate. Details and post-release checks live in the private repository's own handoff.

## Verification

- Private tests of the changed packages ran locally through the parent mount; GitHub Actions `CI gate` on this PR.
