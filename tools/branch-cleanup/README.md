# Branch cleanup

`cleanup.py` deletes this repository's branches whose work is finished. The
[Branch cleanup](../../.github/workflows/branch-cleanup.yml) workflow runs it weekly and on dispatch with its own
token, because agent sessions cannot delete refs from their sandbox. What counts as finished, and what is always kept,
is in its docstring and in [branch hygiene](../../docs/branch-hygiene.md#finished-branches). The private repository
runs this same script from `main` with a workflow and token of its own, so a rule change here applies to both.

Locally, list only (`BRANCH_CLEANUP_APPLY` unset):

```sh
GITHUB_TOKEN=$(gh auth token) GITHUB_REPOSITORY=ziyixi/todofy python3 tools/branch-cleanup/cleanup.py
```

Tests: `bazel test //tools/branch-cleanup:check` (or `python3 -m unittest test_cleanup` in this directory).
