# Storage copies, keys and recovery

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: fleet, storage, kv-store, backup, mail-hero
Check: owner: verify backup freshness, copy integrity, key transitions and restore evidence

## Freshness and access

- Check a fresh Fleet host report, the next VPS and code backup commits and advancing backup ages. Home should
  report no missing previous-key bindings for any of the three. An unknown machine key should get 401 and a
  working one should complete the next backup or copy. Review the refusal counter and any authentication signal.
- After an append-key rollout, verify a full write cycle with the permitted pointer updates before retiring the
  old key. Investigate any `WRITE_MODE_NOT_ALLOWED` before revocation.
- Verify the Storage connection, recent provider errors and free-space tile. The object scan was completed on
  December 3. If a reconnect is needed, the owner can do so while clients are idle. Recheck Home afterwards.

## Copies and drills

- Check that `kv_copy_age_hours` falls below 24 after a daily backup. A fresh primary manifest or an absent
  three-day warning alone cannot confirm the off-site copy.
- Check Storage's `drill_mail_hero_age_hours` and the drill result for `mail-hero-copies`. Investigate a failure
  using its fixed code. The separate application declaration is tracked with the retention change.
- Verify the next complete-copy checks across applications, including Home. Investigate `second_copy_missing`
  using counts only. Keep daily and weekly backups, monthly restore drills, cold Recall reads and a complete
  clean-account and clean-VPS historical restore as separate observations.
- Follow [rebuild verification](../docs/rebuild-verification.md) and the individual runbooks. Record natural
  Newsletter delivery and retrieval separately. Never replay real work to manufacture evidence.
