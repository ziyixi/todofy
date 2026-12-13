# Enforce structured Area and Check headers and add zero-noise handoff reaping

Branch: handoff-lifecycle-governance
Status: merged
Archived: 2026-12-13

## Done

- Extended `tools/handoff/handoff_check.py` (`R5`) and `tools/handoff/test_handoff_check.py` to require structured `Area: <slug[, slug...]>` and `Check: <actions: ... | healthz: ... | file-absent: ... | owner: ...>` header fields on active `Status: follow-up` (`Branch: none`) handoff files.
- Added `tools/handoff/handoff_reap.py` and `tools/handoff/test_handoff_reap.py` (registered in `//tools/handoff:check`) for `--list --area <slug>` filtering, read-only `--check` probe evaluation, and `--apply` archiving of probe-satisfied `Branch: none` follow-ups (leaving `owner:` items untouched, with zero new cron jobs or periodic reminders).
- Populated `Area:` and `Check:` on all 41 active `Status: follow-up` files in `handoff/` and updated `HANDOFF.md`, `AGENTS.md`, `docs/doc-upkeep.md`, and `tools/rules/rules.toml`.
- Pinned the companion private repository commit that adds `Area:` and `Check:` headers to all 24 active private follow-up files.

## Evidence

- Local `bazel test //tools/handoff:check //handoff:check @private//handoff:check @private//ci:check //.github/scripts:docs_test` passed all 26 targets.
- Local `python3 tools/handoff/handoff_reap.py --repo . --check` reported 0 errors across all 41 public follow-ups; `handoff_check.py` (public + private) and `handoff_privacy.py --public-root .` reported 0 findings.
