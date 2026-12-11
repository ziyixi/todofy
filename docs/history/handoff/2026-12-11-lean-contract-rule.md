# Register the Lean contracts as a machine-checked rule

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `tools/rules/rules.toml` rule `LEAN-CONTRACT`: interface rules live in `contracts/<name>-vN/` Lean files, proofs use
  no `sorry` or new axiom, an exporter writes cases only after catching its planted broken implementations, every
  implementation's test replays them each run, a changed rule is a new version, and `contracts/*/exceptions.toml`
  waivers only shrink. Checks: `tools/bazel/lean/check_lean.py` (names the rule on failure) and
  `tools/bazel/lean/export_cases.py`.
- Root `AGENTS.md` cites `[规则 LEAN-CONTRACT]` and matches every contract version (`contracts/*-v*/`), not only v1.

## Evidence

- Local Bazel: the rules registry, docs and Lean tool tests, `//contracts:check` and `//.github/scripts:audit_test`
  pass.
