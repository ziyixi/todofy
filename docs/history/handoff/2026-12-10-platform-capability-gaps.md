# Platform capability gaps

Branch: none
Status: merged
Archived: 2026-12-10

## Closed

Capabilities the apps' `[platform]` declarations marked `opt_out = "pending"` with this handoff, and what replaced each:

- Model Router's restore drill: it drills its own daily copy every month (`restore_drill` by = "self";
  [handoff](2026-12-10-self-restore-drills.md)).
- Recall's archive drill: it reads its Dropbox archive back every month (`restore_drill` by = "self"; same handoff).
- Newsletter's and the release ledger's second copy: Storage copies each daily VPS backup from `vps-copies` (Dropbox)
  into its R2 bucket (`second_copy` by = "storage"; [handoff](2026-12-10-vps-second-copy.md)).

No app.toml names this handoff any more; Mail Hero's own drill stays pending on `mail-hero-copy-drill`.
