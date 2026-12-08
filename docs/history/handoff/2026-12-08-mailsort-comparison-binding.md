# Mailsort release removes the ended comparison model

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- Why: #325 removed `COMPARISON_MODEL` from `mailsort/wrangler.toml` once the per-mail model became Haiku, but the
  live Worker still carried the variable. The release preflight reads a live binding the source no longer declares as
  `BINDING_UNDECLARED`, which needs a person, so main's Mailsort release stopped with `REPAIR_MANUAL_REQUIRED`.
- `tools/cloud-release/control.py` lists `COMPARISON_MODEL` among Mailsort's owner-retired bindings: a normal release
  removes it (`RETIRED_BINDING`); a repair still stops. `test_drift_acceptance.py` pins both and the updated set.
- Local check: `python3 -m pytest tools/cloud-release/tests` (83 passed).

## After merge

- Main's Mailsort release removes the variable. A later change may drop the entry once a verified release has
  removed it, as for the other retired names.
