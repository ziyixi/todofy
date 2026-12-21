# Private merges: one command, and no new pin for an archived note

Branch: claude/project-thread-9b8i8r
Status: in-progress
Updated: 2026-12-21

## Done

- `merge_ready.py --private-pr <n> --pin-pr <m> --merge` merges the private PR in the same call that judged it, with
  GitHub's `sha` guard. Before, a session merged by hand after a separate `READY` answer, so a commit pushed in between
  reached the private `main` without any run.
- `private_handoff.py`: the pinned commit's run also speaks for a later head of the PR whose tree differs only in
  handoff notes. The two private checks that read those notes (handoff check, rule DOCS links) run on the new head
  inside the call. Before, archiving the private note after the pin cost another pin and CI run.
- `private_merge_audit.py` judges past merges by the same rule. AGENTS.md, `docs/ci-cd.md` and the runbooks name the
  command.

## Remaining

- Merge the private half with the command itself, its note archived after the pin; re-pin; archive this note in the
  same push; squash-merge once `CI gate` passes.

## Evidence

- Unit tests with synthetic GitHub answers pass; the pinned Ruff and mypy are clean.
- Read-only against real history: a head whose last commit only archived its note reads as its pinned commit (two
  notes, 7 s); a head with a code change is refused with its paths. The audit over two days flags the same 18 merges
  as before, all without any pin run.
