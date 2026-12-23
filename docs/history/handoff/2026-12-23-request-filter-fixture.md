# Test request filters on both sides of a saved address

Branch: codex/request-filter-fixture
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Change and evidence

The six-click scenario exceeded the existing five-second per-test limit on a Linux runner. Its individual clicks dominate the local timings. Exercise the same actions and assertions as two focused cases, with the exact service and operation address linking them. Check the rendered selection before leaving that address and immediately after reopening it. The timeout and production behavior are unchanged.

Three local uncached runs took 721–774 ms for the original case. With the change the two cases took 427–456 ms and 397–409 ms each. All five dashboard web and handoff targets passed. The original five-second timeout was observed in CI only.

## Merge and verify

Merge before the blocked host recovery branch. Check both actions and URL restoration on the Linux runner.
