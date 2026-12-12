# The owner's passkey on Home's relaxations

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- Every Home write that relaxes a protection takes a passkey proof for exactly it: clearing an app's shed
  (`guard_clear`), switching the quota plan (`quota_plan`), undoing a change (`undo`), and closing or shelving an item
  of the security class or a critical one whose condition is present (`decide`), spent last after every other check.
- Registering a passkey after the first takes a registered passkey's proof (`register_passkey`); the deployment
  variable `DASHBOARD_PASSKEY_RECOVERY` (`off` by default, `reset`) waives it for an owner without any registered
  device. A removal always takes a proof and never removes the last passkey (`last_passkey`). The registration
  window is at most 2 hours, and its variable lives on the `production` environment.
- StartPasskeyAssertion asks only for a purpose its action can take now (`purpose_closed` otherwise), answered as
  `PASSKEY_PRECONDITION`.
- Every registration, removal and proof is written to Home's audit (`passkey_registered`, `passkey_removed`,
  `passkey_proof`, codes only); 首页 lists the last 7 days' registrations and removals and the last day's proofs
  (GetOpsInbox `passkey_activity`), and Duet's brief carries them among its activity.

## Next

- Live checks after the release: `handoff/home-passkey-relaxations-acceptance.md`.
