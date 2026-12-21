# Accept the passkey on Home's relaxations

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: dashboard
Check: owner: confirm Home passkey prompt on first relaxation action

## Done

The release that carries `docs/history/handoff/2026-12-11-home-passkey-relaxations.md` makes clearing a shed,
switching the quota plan, an undo, a close or shelve of a security or critical item and every later passkey
registration take a passkey proof, keeps the last passkey, and lists the passkeys' activity on 首页.

## Remaining

1. After the release, `GET /api/v1/passkeyStatus` answers no `recovery` field (the recovery is off), and the repository
   has `DASHBOARD_PASSKEY_REGISTRATION_UNTIL` only as a `production` environment variable.
2. In the next registration window, registering a second passkey (another device or a security key) asks for a
   registered passkey first; afterwards 首页's 通行密钥 line shows the proof and the registration.
3. On 应用 › 个人控制台 a single passkey shows no remove button; with two, a removal asks for a passkey.
4. 用量's 设为生效套餐, an app's 恢复 and 首页's 撤销 each ask for the passkey; 延后 24 小时 does not.
5. Duet's next brief lists the passkey rows among its activity.

## After release

Archive this file once items 1 to 5 are observed. If a relaxation is refused with a proof for exactly it, fix it
forward in a small pull request or revert the change.

## Disposition

The outstanding checks moved to `handoff/auth-security-live-checks.md`. Consolidation does not establish live acceptance.
