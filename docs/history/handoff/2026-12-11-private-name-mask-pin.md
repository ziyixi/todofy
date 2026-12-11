# Pin the private deny-list mask fix and let it read the private-name cases

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `contracts/private-name-v1`: the cases and their reader are visible to `@private//ci`, whose new
  `private_name_contract_test` runs them against the private deny-list scan of the public handoff files (P1, level
  `word`) and the mask of the paths it prints into the public Actions log. The README says so; the private scanner is
  not in implementations.json because the public checks run without the private checkout.
- Pins the private main commit that fixes that mask: it hid only whole-word names, so a path segment holding a name
  inside a longer word was printed into the public log for a P2 or P3 finding.

## Evidence

- Before the private fix the mask left the name in 600 of the 1,545 cases per deny-listed name the cases hold for; the
  scan itself agreed on every case. After it both agree, and the old mask fails the new test.
- Local Bazel with the private checkout: `@private//ci:check` (13 tests), `//contracts/private-name-v1:check`, the
  two public private-name contract tests and the visibility lint pass.
