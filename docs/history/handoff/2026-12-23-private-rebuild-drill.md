# Pin private second-copy recovery and rebuild drill

Branch: agy/private-rebuild-drill
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: rebuild

## Summary

Advances the private submodule pin to include off-site second-copy recovery, pre-restore write gating, cross-platform
filesystem stats, and the synthetic rebuild drill for the private services (using the `rebuild_drill` macro exported by
PR #1232).

## Verification

- Verified the private rebuild drill, private handoff check, public handoff check, ops inventory check, and privacy
  denylist scan (0 findings) locally before opening the pin PR.
