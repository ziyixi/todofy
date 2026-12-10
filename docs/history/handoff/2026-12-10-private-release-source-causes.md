# Show why a private operation refused its source

Branch: claude/project-thread-b2kqyz
Status: merged
Archived: 2026-12-10

## Done

- `.github/workflows/private-release.yml` lets the three fixed codes of the private source check through as
  `PRIVATE_CAUSE`: `private_release_requires_main_ci` (not a `main` run), `private_release_revision_mismatch`
  (checkout differs from the pinned commits) and `private_release_ci_not_green` (the `CI gate` of `main`'s head is
  not green yet). Before, such a refusal showed only `PRIVATE_OPERATION_FAILED`, and finding the reason meant
  reading the private log.
- `.github/scripts/test_private_release_workflow.py` lists the three codes among the reviewed causes.

## Next

- None.
