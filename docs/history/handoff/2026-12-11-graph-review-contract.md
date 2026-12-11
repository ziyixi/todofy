# Pin a private batch application's daily review interface

Branch: claude/project-thread-5zb6r0
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- New contract `graph.review.v1` (`proto/graph/review/v1/graph_review_service.proto`): `GraphReviewService`, the
  private batch application's daily review exchange through a Workers service binding (no HTTP route): list the open
  review packs, read one a page at a time (assertions with the passage each was taken from, the rules to judge by
  on the first page, what the verdicts so far measured), leave verdicts (one per assertion, the first stands) and
  leave one plain-language report for a pack's day (the first stands), listed with the pack for the owner's daily
  brief to relay.
  Wire JSON like the other binding contracts: the TypeScript wire codec is generated (`//proto/graph/review/v1:ts`,
  registered in `gen_wire_ts.py`); api-linter exceptions sit in the file's header, each with its reason.
- The private side (jobs that leave a pack each day and take the verdicts back, a gateway that answers the new
  contract) is on the private main; another pin already moved the gitlink past it, so this PR leaves the gitlink as
  main has it.

## Remaining

- The consumer (Personal MCP tools `graph_review_packs`, `graph_review_pack`, `graph_review_submit`,
  `graph_review_report` on a new binding, and the report in `day_brief`) follows on a new branch, after the private
  gateway is released (deploy the entrypoint before binding it).

## Merge order

After the private PR.

## Evidence

- Private side: its engine and gateway tests pass locally (listed in its PR); the full private suite runs here.

## After release

- The private release ships the new gateway entrypoint and the jobs' review exchange; the first pages run after it
  leaves the first pack. No new secret, route, binding or CronJob.
