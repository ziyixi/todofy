# Pin a private application's extraction rounds on Router private batches

Branch: claude/project-thread-m1hsgw
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- The private gitlink moves to the private PR that sends a private application's Claude extraction rounds through
  Model Router's private batch interface (CreateBatch, GetBatch, CancelBatch, live since `abdcfe40`) at half the
  token price: each round's items in batches of at most 100 entries and 2.5 MB, read every 20 seconds, cancelled
  when still running 8 minutes after the round started and read for 2 more minutes. Owner decision 2026-12-10:
  Claude calls that need no quick answer use the batch price. Non-Claude rounds keep their Generate calls.

## Remaining

- None. The private PR merged as `f89f110d`; the gitlink points at that commit.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR (local Bazel with this tree's `abdcfe40` parent); the full
  private suite runs here.

## After release

- The private lane ships the application's Worker with the switch on. No new secret, binding, route or schedule.
  The first live batch round comes with the application's next extraction campaign.
