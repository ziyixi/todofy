# Align the prospective macro row with its next-session decision

Branch: fix/macro-store-tail-next-session-clock
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Use the effective final decision instant when reusing macro data. Check historical bytes and compare direct, preloaded and precomputed final rows against the same frozen inputs.

## Evidence

The previous code accepted a store aligned to Friday morning for a Monday 06:00 New York decision. A Friday 16:15 release left the loaded rate, credit and volatility inputs at 4.4, 1.9 and 19 instead of 3.5, 2.2 and 21. Both cold and warm append tests failed on both client and server paths.

Compared the pre-change SDK and the patched SDK directly on two synthetic fixtures. Each has 36 instruments, 1,728 historical rows and 36 forecast rows. The five paths are direct next-session materialization, client append cold and warm, and server tail cold and warm. Every path retained identical historical anchor, feature, label, macro and price bytes. All 70 comparisons covering 16,904,720 bytes matched. The five historical shards in each fixture also matched byte for byte (1,290,440 bytes total).

All four append paths now match the direct tail exactly for rates, credit, VIX and BTC interactions. Across both fixtures the tail feature, normalized macro and raw macro comparisons went from 24 differing buffers to zero. The Friday-only fixture has no Monday BTC quote. A separate boundary fixture exercises all four interactions with a quote present at the decision. A synthetic correction at 06:00:01 changed none of the five paths in either fixture.

The prospective descriptor carries a single aligned macro row. A stale tail without that row needs a local rebuild or a new server bundle when server-only mode is required. No historical shard or notebook is rewritten. All 36 uncached Bazel targets passed. Verify publication and reconciliation on main.
