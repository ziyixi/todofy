# Redesign repository READMEs for architecture and developer onboarding

Branch: readme-architecture-dev-guide
Status: ready-to-merge
Updated: 2026-12-12

## Done

- Rewrote `README.md` and `README.en.md` to present a layered Mermaid architecture diagram, workflow-oriented usage overview, repository layout table, Bazel-only developer guide, common command cheat sheet, and rebuild overview.
- Preserved the generated `<!-- BEGIN service-catalog app-table -->` region in `README.md` unchanged and aligned Chinese and English coverage.
- Added hermetic `bazel run` entrypoints so developer workflows use Bazel's pinned toolchains instead of host `pnpm`, `node`, `python3`, or `ruff`: `//:format`, `//:format_ts`, `//:format_py`, `//tools/service-catalog:generate`, `//tools/service-catalog:rebuild_order_cli`, `//tools/service-catalog:completeness_cli`, `//tools/cloud-config:generate_cli`, `//tools:new_app`, `//proto:materialize`, and `//.github/scripts:doc_links`.
- Updated the private repository's README and added a matching Bazel entrypoint on the same branch.

## Remaining

- Wait for branch `CI gate` to pass, archive this handoff in the final commit before merging, and merge.

## Merge order

- Independent of the private repository pull request (does not move the `private` gitlink).

## Evidence

- `bazel test //.github/scripts:audit_test //.github/scripts:docs_test //tools/service-catalog:check //tools/cloud-config:check //tools/new-app:check //handoff:check` passed (all public targets green, including Ruff, mypy, visibility, isolation, rules registry, and new-app staging).
- Verified all new `bazel run` targets end to end: `//:format`, `//:format_ts`, `//:format_py`, `//tools/service-catalog:generate`, `//tools/service-catalog:rebuild_order_cli`, `//tools/service-catalog:completeness_cli`, `//tools/cloud-config:generate_cli`, `//tools:new_app`, `//proto:materialize`, and `//.github/scripts:doc_links`.
- Private privacy scan over the public handoff files reported 0 findings.

## After release

- Nothing deploys: documentation only.
