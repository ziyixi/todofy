# Daily doc upkeep and the agents' index

Branch: claude/project-thread-047wnk
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- The root AGENTS.md begins with an index every agent starts from: the documents per kind of work and each
  application's AGENTS.md or README. The private repository's AGENTS.md has the same kind of table.
- A CLAUDE.md beside every AGENTS.md imports it, so Claude Code loads the same rules Codex and Antigravity read.
- Rule DOCS (`.github/scripts/doc_links.py`, run by `docs_test`): the index links every AGENTS.md and the README of every
  application without one; every AGENTS.md has its CLAUDE.md and nothing else is in it; relative links, anchors and
  code fences of the living Markdown lead somewhere.
- [docs/doc-upkeep.md](../../doc-upkeep.md): the daily scheduled run that brings the Markdown of both repositories
  back in line with the code after new commits; it remembers the last commits it checked.
- First pass: a code fence joined to a paragraph in the proto README (it swallowed the TypeScript section's end and
  the Python heading on GitHub), a renamed test named in the Newsletter acceptance notes, the shared bundle size
  guard in Mail Hero's CI notes, Personal MCP's Newsletter and run report tools and who uses the connector, the
  documentation guide's missing applications, and a broken anchor in a private document.

## Remaining

- The first scheduled runs: [handoff/doc-upkeep-acceptance.md](../../../handoff/doc-upkeep-acceptance.md).

## Merge order

1. Private documents pull request (no pin needed: documents only, carried by the next pin).
2. This pull request.

## Evidence

- `python3 -m unittest discover -s .github/scripts -p docs_audit.py` passes locally (16 tests), the rules registry
  test passes, Ruff and mypy are clean on the two changed scripts; `doc_links.py --mounted` finds no problem in the
  private checkout.

## After release

- Nothing deploys: documents and a documentation check only.
