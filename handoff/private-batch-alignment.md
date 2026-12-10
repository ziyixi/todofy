# Pin a private batch application's claim alignment

Branch: claude/project-thread-rai6va
Status: in-progress
Updated: 2026-12-10

## Done

- The private gitlink moves to the private PR that adds the private batch application's alignment: after each
  extraction, the claims of every settled chunk become entities (alias links without a model call, vector recall
  through the shared model service, batched decisions for names that have candidates) and hash-chained assertions
  (both passes agreeing: active; one pass: candidate; a second independent source makes a claim active).

## Remaining

- Merge the private PR first, then move this gitlink to its merge commit and merge on a green `CI gate`.

## Merge order

After the private PR.

## Evidence

- The private side's checks are listed in its PR; the full private suite runs here.

## After release

- The application's release (`graph-release` in `private-ops.yml`) ships the new engine module in its ConfigMap; the
  store gains its new tables on the next job's first connection. No new CronJob or secret.
