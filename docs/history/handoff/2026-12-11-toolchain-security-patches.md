# Node and Go security patches, newer Action pins

Branch: claude/project-thread-6hrg77
Status: merged
Archived: 2026-12-11

## Done

- Node 26.9.0 → 26.15.0 (`MODULE.bazel`, `.node-version`). 26.15.0 and 26.13.1 are Node security releases.
- Go SDK 1.27.1 → 1.27.5 (`MODULE.bazel`, `go.mod` toolchain line). Go builds only the API linter and actionlint
  here; 1.27.2–1.27.5 are security and bug-fix point releases.
- `MODULE.bazel.lock` refreshed with `bazel mod deps --lockfile_mode=update`; its Node and Go archive checksums
  match nodejs.org's SHASUMS256.txt and go.dev's download index.
- Actions, each pinned to the tag's commit: `actions/upload-artifact` v7.0.2, `actions/download-artifact` v8.0.2,
  `actions/setup-node` v7.2.0 (ESM rewrite; `node-version-file` unchanged), `pnpm/action-setup` v6.1.1 (v4 ran on
  the deprecated node20 runtime; `package_json_file` unchanged, caching still off by default). checkout, cache and
  setup-opentofu were already on their newest tags.

## Left for their own changes

- Python 3.14.7 → 3.14.11 (standalone archive, `.python-version`, the pinned `python` base image digest and the
  image venv version in `tools/bazel/images/runtime_tree.py` move together) and Bazel 9.3.1 → 9.3.3 (changes every
  CI cache key).
