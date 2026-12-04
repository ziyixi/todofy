# Pin the private per-branch handoff and enforce the static root

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done

- The public half: `ROOT_RULES_ENFORCED` in `tools/handoff/handoff_check.py` is True, so R1 (size) and R2 (static)
  are errors for the public root; `PRIVATE_ROOT_RULES_ENFORCED` stays False, so the private submodule's root is still
  advisory under `--profile private`. The tests keep both halves of the advisory test with explicit patches and add
  `test_root_rules_are_enforced`.
- The root HANDOFF.md drops its pointer to the root-rules follow-up, and its private line now says private work is
  recorded only in the private repository's own handoff files, starting from its HANDOFF.md (still the only link
  into `private/`). AGENTS.md says the same. The root is about 3.9 KB, with 0 errors and 0 warnings.
- The root-rules follow-up is archived as `docs/history/handoff/2026-12-04-handoff-root-rules.md`.

## Remaining

The pin itself: it pins the private submodule at its per-branch handoff layout: the same handoff check with the
private profile, a deny-list for the public handoff files, and the fix-run prompt keeping a per-branch file; no
release expected.

1. Push the private change first, then move the `private` gitlink in this branch to its head. Nothing else changes.
2. Push and check the branch CI as listed under Evidence.
3. The private change's last commit archives its own handoff file: move the gitlink to that head and check the
   branch CI again. Merge the private change only after the run on its final head is green with release=false. Its
   merge commit's first parent must be the private main this pin started from; otherwise treat the next step as a new
   pin and read release= again.
4. Re-pin `private` at that merge commit (the same tree) and check the branch CI again.
5. The last commit archives this file as `docs/history/handoff/<merge date>-private-handoff-per-branch.md` with
   `Status: merged` and `Archived:` that date, saying only that the private submodule is pinned at the merge of its
   per-branch handoff layout, with no release. Squash-merge the same green SHA.

## Merge order

After the private handoff profile change (#235, archived as `2026-12-04-handoff-check-private-profile`), which is
now on `main`. The merge window follows the private repository's own handoff files.

## Evidence

To check on the last branch run before the squash-merge (record results, not run IDs):

- Changes: the merged-branch handoff step is green. The selected public tests are `//tools/handoff:check`,
  `//handoff:check_test`, `//.github/scripts:docs_test` and the readers of the whole-repository audit files
  (`//.github/scripts:audit_test`, `:generated_config_test` and the two `//tools/cf-guard` tests), with no release
  or Worker recipe target.
- Private Bazel plan log: the public handoff deny-list step prints only its one summary line, with 0 findings and
  nothing else. `PRIVATE_PLAN_SUMMARY` shows `release=false`, and every `*_deploy` output is false. The private
  handoff check and deny-list tests pass, and so does the rollback drill.
- `CI gate` is green. If the plan shows `release=true`, stop: the pin would release the private application and
  redeploy Home, so follow the private repository's release window before merging.

## After release

- The `main` run re-runs the selected private tests with `release=false`, builds Home's private-publication artifact
  without deploying it, and skips Private deploy and Dashboard deploy. `CI gate` and the same-SHA
  `Personal cloud reconcile` are green.
- Rollback: revert the squash commit. The gitlink returns to the previous pin and the switch to False; nothing
  deploys. To relax only the public root rules, set `ROOT_RULES_ENFORCED = False` and, in the same change, update
  `test_root_rules_are_enforced`, which asserts the switch is True and that an oversized public root fails.
