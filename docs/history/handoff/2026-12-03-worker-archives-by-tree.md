# Worker archives identified by the code tree

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-03

## Done

Preparation for tree-based reuse, without changing reuse: main still reuses only exact-SHA branch runs.

- The Changes job reads `HEAD^{tree}`; the Bazel plan records `tree` and `main_always` (selected tests tagged
  `main_always`, `cpu` or `container`, which must also be `external` or `no-cache`, so they always run).
- Worker archives and the plan are uploaded as `worker-<app>-<tree>` and `bazel-plan-<tree>`; `worker-release.yml`
  downloads by the release source's tree, and `artifact.py stage` checks the manifest's app, checksum and tree. Images
  and the Recall extension embed the commit and keep their SHA names.
- Tasks answers `BUILD_TREE` (`x-tasks-build`) and its web build stamps the tree, so the outdated banner compares tree
  to tree. `BUILD_SHA` is still injected at deploy time.
- Wrangler's dated `README.md` is left out of Worker archives, so one tree builds byte-identical archives.

## Evidence

Bazel query over the changed files selects the 14 Worker releases and no image, VPS or private release.

## After release

All 14 Worker releases should download `worker-<app>-<tree>` and deploy once, and Tasks' live `BUILD_TREE` should
equal the deployed main's tree. Rollback note: once Tasks runs with `BUILD_TREE`, a revert must keep
`"tasks": {"BUILD_TREE"}` in `RETIRED_BINDINGS`, and a repair to an older Tasks source waits for the next normal
release. A manual dispatch that reuses a run from before this change finds no tree-named archive and must rebuild.
