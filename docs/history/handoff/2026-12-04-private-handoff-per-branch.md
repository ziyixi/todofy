# Pin the private per-branch handoff and enforce the static root

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-04

## Done

- The public half: `ROOT_RULES_ENFORCED` in `tools/handoff/handoff_check.py` is True, so R1 (size) and R2 (static)
  are errors for the public root; `PRIVATE_ROOT_RULES_ENFORCED` stays False, so the private submodule's root is still
  advisory under `--profile private`. The tests keep both halves of the advisory test with explicit patches and add
  `test_root_rules_are_enforced`.
- The root HANDOFF.md drops its pointer to the root-rules follow-up, and its private line now says private work is
  recorded only in the private repository's own handoff files, starting from its HANDOFF.md (still the only link
  into `private/`). AGENTS.md says the same. The root is about 3.9 KB, with 0 errors and 0 warnings.
- The root-rules follow-up is archived as `docs/history/handoff/2026-12-04-handoff-root-rules.md`.
- The private submodule is pinned at the merge commit of its per-branch handoff layout (the same tree as the head
  this branch's first run checked; its first parent is the private revision the previous pin named). No release.

## Evidence

- Branch run on the private change's head: Changes green with every `*_deploy` false; Private Bazel planned
  `release=false` and ran the selected private tests (all passed, 0 retried); the public handoff deny-list step
  printed only its summary line with 0 findings; no private label line in any private job log; `CI gate` green.
- The last commit only moves the gitlink to the merge commit (identical tree) and archives this file.

## After release

- The `main` run re-runs the selected private tests with `release=false`, builds Home's private-publication artifact
  without deploying it, and skips Private deploy and Dashboard deploy. `CI gate` and the same-SHA
  `Personal cloud reconcile` are green.
- Rollback: revert the squash commit. The gitlink returns to the previous pin and the switch to False; nothing
  deploys. To relax only the public root rules, set `ROOT_RULES_ENFORCED = False` and, in the same change, update
  `test_root_rules_are_enforced`, which asserts the switch is True and that an oversized public root fails.
