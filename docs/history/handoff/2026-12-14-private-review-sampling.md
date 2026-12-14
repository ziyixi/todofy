# A private application's review sampling, rules and pack tally

Branch: claude/project-thread-dxoeip
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- `graph.review.v1` gains three optional fields: `ReviewItem.reader` (the extraction version that read an item),
  `ReviewItem.held_by` (the check holding a held item) and `GetReviewPackResponse.pack_judged` (the pack's own
  verdicts so far, counted as `measurement` counts the verdicts before it). Optional, so the gateway and Personal MCP
  deploy in either order; Personal MCP's `graph_review_pack` passes them through and its description and the
  personal-cloud skill say to add `pack_judged` to `measurement` for today's numbers.
- The private gitlink moves to the private branch that draws the review's random sample per source, gives the
  review's rules every predicate, adds a check primitive and a check, scopes ended relations at extraction and counts
  each pack's own verdicts at the gateway.
- The gitlink also carries a follow-up in the same private application: while a revision of its extraction has too
  few judged held items, its quality gate is decided by the newest measured revision of the same family, so a
  revision no longer keeps promotion paused for days.

## Remaining

- None. The private PR merged; the gitlink points at its squash commit. What to look at after the release is in the
  private repository's own follow-up notes.

## Merge order

After the private PR (merged).

## Evidence

- Private: engine tests, the checks replay with Python/Go parity and the gateway's tests pass locally. This
  repository: the pin run's checks.
