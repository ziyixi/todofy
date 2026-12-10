# Give Model Router a second private caller for batch jobs

Branch: claude/project-thread-rai6va
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- `catalog.ts` holds the private callers' table: `private-app` unchanged, and `private-jobs` for unattended batch
  jobs: Claude Haiku 5.5 to generate and BGE-M3 to embed, nothing else, on the same stateless route without stored
  content.
- `private-jobs` stops on its own: its recorded estimate for the UTC month reaching $10 (`CALLER_SPEND_LIMIT`), and
  the whole account's recorded Anthropic estimate reaching $75 (`CALLER_YIELDED`), so the other apps keep the
  headroom below the provider limit. Both are `RESOURCE_EXHAUSTED` until the month ends.
- Private embeddings leave a record without content; the hourly rollups of private calls are kept per caller.
- Runtime tests: the catalog and refused methods, the unstreamed Haiku call and the embedding without stored
  content, the monthly limit, and the yield level on both sides of $75.

## Remaining

- None: merged on a green `CI gate`; the Model Router release carries it.

## Merge order

Independent. The private application that binds `private-jobs` lands later and is released separately.

## Evidence

- Local: Model Router typecheck, lint and runtime tests (see the PR).

## After release

- The first `private-jobs` calls show in the Router console under that app, without content.
