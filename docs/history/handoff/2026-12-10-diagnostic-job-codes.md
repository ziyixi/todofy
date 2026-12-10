# Accept the job kit's failure codes in private diagnostics

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- `tools/bazel/ci/private_diagnostics.py`: `JOB_CODES` is the job kit's `FAILURE_CODES` (imported from
  `packages/py-jobkit`; the private workflows run the script from the checkout, so it adds the kit's directory to the
  path when the import fails), the private jobs' own reviewed codes (`PRIVATE_JOB_CODES`) and the operation's own
  (`no_reason`, `still_<phase>`). The kit's Storage codes (`storage_unreachable`, `list_refused`, …), which a private
  job using the kit can log, were missing before and showed only as an unknown step.
- `docs/ci-cd.md` says which job codes leave the private boundary.

## Evidence

- `tools/bazel/ci/test_private_diagnostics.py`: every kit code projects to `STEP,JOB_<CODE>,FAILED`; the private list
  repeats none of them. Running the script directly from the checkout projects `job_storage_unreachable`.

## Next

- Nothing: a code the kit adds is accepted on the next release; a private job's new code is added to
  `PRIVATE_JOB_CODES` in the parent.
