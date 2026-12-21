# Operational guardrails and unattended fixes

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: dashboard, personal-mcp, ops
Check: owner: verify the next scoped fix, late-round refusals and the resulting brief

- Check the next policy-authorized change from approval through the trusted fix gate, CI, merge and live
  verification. A moved pin must use the trusted base. Check the [change limits](../.codex/README.md).
- A guarded or owner-only item may receive an explanation. Verify it returns to the owner after the explanation
  expires if unresolved. The next full brief should describe each outcome once. Recovered items should stay quiet.
- Verify Home reads the enabled workflow list. A timely round receives instructions. A late duplicate receives
  none, cannot check in and leaves no new item or mode reduction. Verify the existing T1 and T2 authority limits.
- Check connection health and the renewal queue against actual grant dates. Confirm the next relevant merge
  appears among infrastructure changes in the brief.
