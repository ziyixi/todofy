# Newsletter: say where a Notion body conflict differs

Branch: claude/project-thread-mbre6k
Status: merged
Archived: 2026-12-04

## Why

Two Notion replica pages of 2026-11-19 (a material and that day's edition) have been quarantined with
`NOTION_PROJECTION_CONFLICT` since that morning, re-read hourly (360 attempts by 2026-12-04). Email and SQLite are
unaffected. Read through the owner's Notion session, both pages hold exactly what the engine wrote in one append
each and nobody edited them afterwards: the edition's 57 blocks match the frozen edition's text and links block by
block, and the material has its two versions (9 + 23 blocks). The UI only renders the first blocks of a long page,
which made the material look as if it ended with a duplicated heading; it does not. So the difference lies in how
the API returns some block, which the engine compared and never said.

## Done

- `notion_sync`: every body comparison that fails raises `BodyConflictError` with a safe detail (counts read and
  expected, first differing block, its kind, which aspect: text, link part, annotations, unreadable block or
  rich-text kind; lengths, offset, code points only for whitespace, controls, a fixed list of invisible format
  characters and ASCII punctuation, never tag characters, which spell letters). A link that does not parse is
  compared whole, and a shape it cannot describe still gets its position (`aspect=unknown`). Other conflicts record
  their fixed `notion_*` code or the exception class. No text, URL or ID is ever recorded.
- The journal keeps it in `notion_entities.conflict` (added to existing databases), clears it when the page matches
  again, and keeps the original reason when a later recovery read cannot judge the conflict (unbound page, all
  versions written). `summary()` and the read-only `notion_cli status` list it.
- Conflict recovery of a pending version also accepts the page when its next chunk landed without acknowledgement
  (the append path then acknowledges it by reading, as after a restore); it never appends again.
- `newsletter.ui.v1.Replica.conflict_detail` (field 7) carries it; the console's backup page shows it under the
  record. Fixtures updated by hand (the field follows `notion_url`).
- `newsletter/docs/notion.md` documents the detail.

## After release

- Wait for the next hourly read of the two pages and read the detail on the console's backup page (or
  `notion_cli status`).
- Then fix by what it says: a Notion storage-format difference gets a narrow, tested equivalence in
  `notion_sync` (like the `%3A` rule); a real page difference gets the page aligned with the frozen snapshot.
- Then confirm the item disappears from Home and close the Newsletter line in `handoff/ops-live-checks.md`, which
  carries this follow-up.

## Merge order

Independent. Releases the Newsletter image (VPS) and the Newsletter console; no private release expected.

## Evidence

- Local (Python 3.14 venv, generated protos stubbed because Bazel cannot fetch here): the Notion sync, content,
  intake and API tests pass (291), ruff and mypy --strict on the changed modules pass.
- Independent review (sync correctness, privacy, contract and CI) found four issues, all fixed with tests that fail
  before the fix: tag characters named by code point, a link that does not parse losing the whole detail, recovery
  overwriting a non-body reason with the generic code, and `notion_cli status` not listing conflicts.
- Pull request CI (#251): green on the first commit and on the review fixes; this archive commit reruns it.
