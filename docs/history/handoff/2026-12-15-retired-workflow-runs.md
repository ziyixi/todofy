# Retired workflows leave the Actions list

Branch: claude/project-thread-0nadwe
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- The Actions list kept six workflows whose files had been deleted between September and early November (`infra.yml`,
  `native.yml`, `bazel.yml`, `mail-hero-backup-image.yml`, `tasks-planning-import.yml`, `tasks-todofy-import.yml`),
  because 92 of their runs were still stored. All 92 were deleted with `gh api -X DELETE repos/<repo>/actions/runs/<id>`
  (204 each, from a cloud session); GitHub then dropped the six workflows (`actions/workflows/<id>` answers 404). The
  Actions page now lists 22 entries: every workflow file on `main` (reusable ones included) and GitHub's own Dependency
  Graph. No file on `main` was unused: each ran in the last days or is called by another workflow, so none was removed.
  The private repository has one workflow (Branch cleanup) and no runs of deleted files.
- [Branch hygiene](../../branch-hygiene.md) step 6: the weekly run now finds and deletes the runs of retired workflows
  in both repositories (not on `main`, not `dynamic/`, added by no open pull request, newest run at least fourteen days
  old), so the list stays clean after a workflow file is removed.

## Evidence

- Runs paged with `actions/runs?per_page=100&page=N` (8,899 runs, no filter) and grouped by `path`; the six paths above
  were the only ones not on `main` apart from `dynamic/dependabot/update-graph`. No file on `main` or in an open pull
  request names them.
- After the deletes: `actions/workflows` total 22, each path present on `main`; the public Actions page's sidebar shows
  the same 22.
