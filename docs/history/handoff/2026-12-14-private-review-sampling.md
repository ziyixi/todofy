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
- The private side (the review's random sample drawn per source, the review's rules for every predicate, a check
  primitive and a check, ended relations scoped at extraction, each pack's own verdicts counted at the gateway, and a
  revision's quality gate decided by the newest measured revision of its family until it has its own) merged in the
  private repository; a later pin on `main` already carries it, so this PR's gitlink equals `main`'s.

## Remaining

- None. Both private PRs merged; `main`'s gitlink includes them. What to look at after the release is in the
  private repository's own follow-up notes.

## Merge order

After the private PR (merged).

## Evidence

- Private: engine tests, the checks replay with Python/Go parity and the gateway's tests pass locally. This
  repository: the pin run's checks.
