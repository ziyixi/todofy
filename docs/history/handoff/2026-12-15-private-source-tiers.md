# Pin a private application's generic-end gate and source tiers, with two review measurements

Branch: claude/project-thread-y07h3j
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- The private gitlink moves to the private change that drops links whose end names no specific thing, makes links
  from the press wait for a second independent source instead of a precision gate, and measures how far two judges
  agree and how many links each reading keeps (details in the private repository's handoff file).
- `proto/graph/review/v1/graph_review_service.proto`: `ReviewMeasurement` gains `breaker_agreement` (12,
  `VerdictAgreement`: judged, agreed, weekly_only_supported, review_only_supported) and `recall_by_reader` (13,
  `map<string, LinkRecall>`: event and structure links derived and verified), both OPTIONAL.
- Personal MCP: `graph_review_pack`'s description names both; its test passes them through.
- Fleet web `ui_check.json`: the status fixture carries a workload inventory with a scheduled job whose last run failed
  (with its failure reason and exit code) and a paused one, so the browser check covers those rows.

## Remaining

- None here. The checks after the private release are in the private repository's follow-up file.

## Merge order

After the private PR, which merged first. Another branch's pin reached main first with a sibling private commit, so
the gitlink points at the private main's head, which contains both.

## Evidence

- Local: Prettier on the Personal MCP and Fleet files, the handoff checker.
- CI on the first pin: the private plan and all three private test shards passed, and every public check that ran;
  only the pinned-commit-on-private-main requirement and its aggregator failed, as before the private merge.
