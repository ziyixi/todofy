# Markdown leaves the repository audit

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-03

## Done

- Every audit package uses the `source_audit_files` macro from `//tools/bazel/audit:audit_files.bzl` (website
  packages: `website_sources` from `//website:sources.bzl`), which also emits `doc_audit_files`. The root lists
  `AUDIT_ROOTS` once; `//:repository_audit_files` and `//:repository_doc_files` follow it.
- Markdown is no longer an input of the repository audit (`bazel_test.py` refuses a `.md` path in its manifest).
  `//.github/scripts:docs_test` keeps the documentation checks: migration references, dev commands, the rollback note,
  infra doc privacy and a word and substring scan for the private application's name over all Markdown.
- That scan found the name in one public document, which now says "the private application".
- The old macros stay unused in `tools/bazel/audit/sources.bzl` and `website/bazel.bzl`, because editing them would
  reselect the Website release; `test_audit_sources` refuses loads of them. Remove them with the next change that
  publishes the Website anyway.

## Evidence

Bazel query: no `.md` in `deps(//:repository_audit_files)`; a doc-only change now selects only `docs_test` (plus
`//handoff:check_test` for handoff files) instead of the four global tests, and docs that apps read keep their app
tests. No release is selected.

## After release

The first pull request after this one runs the global audit tests once; later documentation-only pull requests should
select only `docs_test`.
