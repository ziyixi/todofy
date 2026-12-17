# Pin a private application's breaker hand-off to its daily review

Branch: claude/project-thread-abhu7r
Status: merged
Updated: 2026-12-17
Archived: 2026-12-17

## Done

- Points the private gitlink at the private branch whose ops policy hands a private batch application's promotion
  breaker item to that application's daily review loop (a harmless rule with `handler`, which Home parses since the
  public PR that added it), and whose review compares the weekly judge and the review on the breaker's holds by
  extraction version, the holds the weekly judge rejected included. The private application's own handoff file has
  the details.
- Contract `graph.review.v1`: `ReviewMeasurement.breaker_by_reader` (14) with `BreakerReading` (each judge's tally
  and their agreement); `ReviewItem` comments name the `held_by` values that are no check (`breaker`, `genre`) and
  the states a held item may have (`rejected`, `retracted`). Personal MCP's `graph_review_pack` description names
  both.

## Remaining

- None here. The private application's own follow-up file lists the checks after its release.

## Merge order

The private PR merges first, after this PR's checks other than the pin task pass; then this PR, re-pinned.

## Evidence

- Local: `buf format` and `buf lint` clean; Personal MCP tsc and unit tests pass with the new field.
- Every private test shard of this PR's CI passed before the private PR merged; the gitlink then points at the
  private merge commit.
