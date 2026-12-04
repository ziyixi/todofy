# Newsletter: accept Notion's readback of a link's `source` parameter

Branch: claude/project-thread-mbre6k
Status: merged
Archived: 2026-12-04

## Why

The conflict diagnostic released with #251 read both quarantined 2026-11-19 pages on its first hourly read after
release (attempt 361): the edition at block 27 and the material at block 24, each
`kind=paragraph link_query len=0/16 at=0 char=end/other`. Both blocks link the same government press page whose
frozen URL ends in a `?source=<site>` query of 16 characters. Read through the owner's Notion session, the page stores
that query; the API returns the link without it. So the append response did not match (version unknown) and neither did the
readback (conflict). Links with other parameters (`trk`, `icid`, `ftag`, `from`, `id`, `uri`, ...) on 89 synced
editions read back intact, so this is one parameter, not every query.

## Done

- `notion_sync._link_signature` leaves out a `source` query parameter on both sides of the readback comparison, and
  a query left empty counts as none. The frozen blocks, their hashes and the outgoing links are unchanged.
- Tests: the signature with the parameter dropped, kept, left as an empty query, beside another parameter or a
  fragment; similar names (`sources`, `Source`) and other changes still differ; an append whose response drops the
  parameter completes without a second append; a quarantined unknown version recovers in one read-only step.
- `newsletter/docs/notion.md` names the second equivalence.

## After release

- The next hourly read should acknowledge both pages and clear them; then confirm Home and close the Newsletter line
  in `handoff/ops-live-checks.md`, which carries this follow-up. If either still conflicts, its new detail says where.

## Merge order

Independent. Releases the Newsletter image (VPS); no console or private change.

## Evidence

- Local (Python 3.14 venv, generated protos stubbed): the Notion sync, content, intake and API tests pass (303); the
  seven new tests fail without the change; ruff and mypy --strict pass.
- Independent review (equivalence scope, by brute force over 54,241 link strings; recovery on the real page shape):
  no defect; one wording fix in `newsletter/docs/notion.md` for the empty-query rule.
- Pull request CI (#252): green on the change; this archive commit reruns it.
