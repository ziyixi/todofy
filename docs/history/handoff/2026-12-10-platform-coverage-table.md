# The platform coverage table is generated

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- docs/service-catalog.md "Platform capabilities" has a generated table (region `platform-table`): each public app's
  profile, state, backup, second copy, restore drill, switcher and VPS volume claims as its `[platform]` block declares
  them, or the opt-out and the handoff or app it names. `catalog.py` writes and `--check`s it (`generated_docs`, kept
  apart from `generated_files` because the Markdown-free audit staging regenerates only those);
  `//tools/service-catalog/tests:test_completeness` compares it, with the document as data (`//:service_catalog_doc`).
