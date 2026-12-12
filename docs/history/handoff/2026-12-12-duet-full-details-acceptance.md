# Duet shows every ops item in full: acceptance

Branch: none
Status: merged
Archived: 2026-12-12

Home lists the security class's items in full to Duet and closes recovered ones by itself (design:
`dashboard/docs/design.md` §11 Brief, §16; the change is archived as `docs/history/handoff/2026-12-12-duet-full-details.md`).
Still to see on live data after Home's release:

- The owner's `ops_item_get` of a security item answers its app, code, plan and `detail`, and `details` is null.
- The recovered security item open at merge time closes with the reason `recovered` on the first tick after the next
  full brief read (it stayed away for more than six hours already), and no light read names it again.
- The next read that has a security item names it in full and never says its details are only on Home.

## Accepted 2026-12-12

Home and Personal MCP were released by main's `CI and deploy` for the merge.

1. The owner's `ops_item_get` of the recovered security item answered `security: true`, its app, code, severity and
   state, `details: null`, no decision token, and `detail` with the item's evidence (its recovery time), no rule and no
   attempts left.
2. The light read after the release listed no new critical item and no security count; the next full read came at
   06:01 UTC, and the tick at 06:30 UTC closed the item with the reason `recovered`.
3. The light read after that full read listed a new security item in `needs_owner` in full (id, app, code, conclusion,
   actions) with `security: true`, and both security counts at 0.
