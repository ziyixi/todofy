# Pin the private notes app's single archive notebook

Branch: claude/project-thread-qz7fr8
Status: ready-to-merge
Updated: 2026-12-10

## Done

- Pins the private submodule: the private notes application keeps every app's archive copies in one archive
  notebook, each app under its own folder, and its release moves the earlier per-app notebooks into it (details and
  checks in the private handoff).
- `proto/notes/v1`: comments say an app's copies go under its own folder of the one archive notebook; no wire change.
- `tools/bazel/ci/private_diagnostics.py`: the release's new `archive_layout` step may leave the boundary as
  `STEP,ARCHIVE_LAYOUT,<OUTCOME>`.

## Merge order

The private PR first, then re-pin its squash commit here, then the private notes release.
