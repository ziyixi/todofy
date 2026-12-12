# Let Worker releases read an unset passkey recovery as off

Branch: claude/project-thread-epkv3h
Status: merged
Archived: 2026-12-11

`2026-12-11-home-passkey-relaxations.md` added Home's deploy switch `PASSKEY_RECOVERY`, which Home's deploy wrapper
reads as `off` when the GitHub variable `DASHBOARD_PASSKEY_RECOVERY` is unset or empty. The release control
(`tools/cloud-release/control.py` `operational_values`) still required every deploy switch to be set, so from that
merge on every Home release and every check-only recipe preflight stopped with `OPERATIONAL_INPUT_MISSING`. A
failed preflight holds back all other Worker deploys of the run, so the Model Router fix of
`2026-12-11-budget-counted-from.md` was not released either.

## Done on this branch

- `control.py` `OPERATIONAL_DEFAULTS`: a switch whose wrapper reads unset as a value gets that value (only
  `DASHBOARD_PASSKEY_RECOVERY` → `off`); every other switch must still be set.

Tests: `tools/cloud-release/tests/test_release.py` (unset and empty recovery read as off, `reset` kept, an unset
switch without a default still refused).
