# Count a caught-up due unit as in sync on Home's 发布 page

Branch: agy/releases-caught-up
Status: merged
Updated: 2026-12-16
Archived: 2026-12-16

## Done

- Home's 发布 page showed the private application and the component library as 收敛中 for hours after each release.
  Deploy writes each unit's `due` verdict into `desired.json` before its own releases and before the private lane
  settles, and judges again only at its next record; GitHub delays and skips its hourly schedule (recent scheduled runs
  came four to eight hours apart), so the stale `due` stayed while `releases.json` already named the desired commit.
- `dashboard/worker/src/releases-view.ts` now counts a `due` unit whose newest verified receipt is the desired commit
  (and, after a dispatch, was verified at or after it: `desired.json` `units.<unit>.after`, now kept by
  `release-ledger.ts`) as in sync, and as converged in the page header. Deploy's own judgement and releases are
  unchanged. Tests in `dashboard/worker/test/release-ledger.test.ts`; `dashboard/docs/design.md` §4.4 says the rule.

## Remaining

- None.

## Merge order

Independent.
