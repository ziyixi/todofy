# Generated rebuild plan in docs/rebuild.md

Branch: claude/project-thread-x003io
Status: in-progress
Updated: 2026-12-10

## Done

- `rebuild_order.py --write` renders the deploy order (placeholders first, private Workers counted, not named) and one
  row per app from its `[platform]` block (state, backup, off-account copy, restore drill, credentials to redo) between
  `<!-- BEGIN rebuild-plan -->` and `<!-- END rebuild-plan -->`; `--check` refuses a stale region.
- `test_rebuild_order` (in `completeness_test`) compares the region with the doc (`//:rebuild_doc`).
- The hand-written restore table names Todofy, Storage and Recall too; the second-copy paragraph points at the table.

## Evidence

- `//tools/service-catalog:completeness_test`, `//tools/service-catalog/tests:check`, docs and generated-config tests
  pass locally.
