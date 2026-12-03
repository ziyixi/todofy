# Enforce the static root handoff rules

Branch: none
Status: follow-up
Updated: 2026-12-03

## Remaining

`//handoff:check` (`tools/handoff/handoff_check.py`) checks that the root [HANDOFF.md](../HANDOFF.md) stays at most
6144 bytes (R1) and static (R2: no `Branch:`/`Status:`/`Updated:` lines, no backticked commit SHAs). Both rules only
print warnings while `ROOT_RULES_ENFORCED = False`, because the private application's automated runs still append
their notes to the root HANDOFF.md.

Once that automation writes a per-branch `handoff/<slug>.md` (or only the private HANDOFF) instead:

1. Set `ROOT_RULES_ENFORCED = True` in `tools/handoff/handoff_check.py`.
2. Move any lines the automation added to the root into handoff files or dated archives, and drop the root's
   sentence that points at this file.
3. Run `python3 tools/handoff/handoff_check.py --repo .` and `bazel test //handoff:check //tools/handoff:check`.

## After release

Archive this file with `Status: merged` in the change that flips the constant.
