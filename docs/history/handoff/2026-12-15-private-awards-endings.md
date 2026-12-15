# Pin a private application's award relation, stricter endings and wider review context

Branch: claude/project-thread-y07h3j
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- The private gitlink moves to the private change that reads a prize's winner as receiving the award rather than
  taking part in an event, reads a relation as ended only when the text says the whole tie is over, and shows the
  daily review more text before each quote (details in the private repository's handoff file).
- `proto/graph/query/v1/graph_query_service.proto`: `Predicate` gains `PREDICATE_RECEIVES_AWARD = 38`.
- `proto/graph/review/v1/graph_review_service.proto`: `ReviewItem.untrusted_before` is up to 1,200 characters.
- Personal MCP: the graph tools accept the new predicate; `graph_review_pack`'s description gives the new context
  length.

## Remaining

- None here. The checks after the private release are in the private repository's follow-up file.

## Merge order

After the private PR, which merged first. Another branch's pin reached main meanwhile, so the gitlink points at the
private main's head, which contains both.

## Evidence

- Local: Prettier on the Personal MCP files, the handoff checker.
- CI on the first pin: the private plan and all three private test shards passed, and every public check that ran;
  only the pinned-commit-on-private-main requirement and its aggregator failed, as before the private merge.
