# Duet shows every ops item in full: acceptance

Branch: none
Status: follow-up
Updated: 2026-12-12

Home lists the security class's items in full to Duet and closes recovered ones by itself (design:
`dashboard/docs/design.md` §11 Brief, §16). Still to see on live data after Home's release:

- The owner's `ops_item_get` of a security item answers its app, code, plan and `detail`, and `details` is null.
- The recovered security item open at merge time closes with the reason `recovered` on the first tick after the next
  full brief read (it stayed away for more than six hours already), and no light read names it again.
- The next read that has a security item names it in full and never says its details are only on Home.
