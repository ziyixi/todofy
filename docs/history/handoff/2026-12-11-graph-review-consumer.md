# Let the daily reviewing session use the link graph's review exchange, and relay its report

Branch: claude/graph-review-mcp-179697848213930
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- Personal MCP binds the private batch application's review entrypoint (`GRAPH_REVIEW`, `GraphReviewApi`, props
  source `personal-mcp`) and offers four main-connection tools (`src/graph-review.ts`): `graph_review_packs` (the
  open packs, newest first, each with what its verdicts measured and the report left for it), `graph_review_pack`
  (one pack a page at a time), `graph_review_submit` (verdicts, the first per assertion stands) and
  `graph_review_report` (one plain-language report of at most 600 characters per day, the first stands). Every
  text field the exchange returns is untrusted data.
- `day_brief` full mode reads the packs and relays the newest report left since `since` as `graph_review`
  (day, summary, reported time); its instructions say to pass it on in a sentence or two, without asking the owner
  to approve anything. A missing binding or a failed read only names `graph_review` in `unavailable`.
- Tool lists follow: the ops gate's main tool set, the integration check, Home's drift baseline, the skill and the
  README.

## Remaining

- After merge and deploy: one `graph_review_packs` read through the connection; the daily reviewing session then
  runs from the private runbook.

## Merge order

After the private release that deployed the review entrypoint (the binding needs it).

## Evidence

- `tsc -p tsconfig.json`, `vitest run` (154 tests) and eslint pass in `personal-mcp/worker`.

## After release

- Deploy Personal MCP; refresh Home's drift baseline if it reports the new tools.
