# Enforce the static root handoff rules

Branch: none
Status: merged
Archived: 2026-12-04

## Done

`//handoff:check` (`tools/handoff/handoff_check.py`) checks that the root [HANDOFF.md](../../../HANDOFF.md) stays at
most 6144 bytes (R1) and static (R2: no `Branch:`/`Status:`/`Updated:` lines, no backticked commit SHAs). Both rules
printed only warnings while the private application's automated runs still appended their notes to the root.

- The private application's fix-run prompt now keeps a per-branch handoff file in the private repository, so nothing
  appends to the public root any more.
- `ROOT_RULES_ENFORCED` is True: R1 and R2 are errors for the public root. Setting it back to False makes them
  advisory again (rollback only); `test_root_rules_are_enforced` asserts True, so that change also updates the test.
- The private submodule's root follows its own switch, `PRIVATE_ROOT_RULES_ENFORCED`, which stays False; its R1 and
  R2 are still warnings under `--profile private`.
- The root no longer points at this follow-up, and its private pointer names the private repository's own handoff
  files, starting from its HANDOFF.md. `python3 tools/handoff/handoff_check.py --repo .` reports 0 errors and
  0 warnings.
