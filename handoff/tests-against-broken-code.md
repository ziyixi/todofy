# Tests that notice broken code

Branch: claude/project-thread-o908km
Status: in progress
Updated: 2026-12-22

The code is broken on purpose in local copies, never in a commit, to see whether a test fails. Where a fault that matters
went unnoticed, a test is added or sharpened; what turned out to be wrong in the code itself is fixed with its test.

## Done

- First areas: login and access, backup and restore, deletion and retention, budgets, mail delivery, jobs and retries,
  releases. Each commit says which fault its test catches, or what the fix changes in production.

## To do

- A second reader checks each area's commits, then `bazel test` over the changed packages and the merge.
- The other apps after that. The private applications are kept in their own repository's notes.
