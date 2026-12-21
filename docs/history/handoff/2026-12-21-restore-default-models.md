# Restore the private applications' default models and cover Claude's maintenance branches

Branch: claude/project-thread-90hmw6
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

- Advances the private pointer: the private applications' default models go back to the Claude model they used before
  2026-12-20, the other providers' models stay selectable. Details are in the private repository's own handoff.
- CI's refusal of new scripts on the weekly CI health and rules runs' branches covers `claude/` names as well as
  `codex/` ones; `.codex/README.md` says so.

## Merge order

The private change merges first, once this branch is green on its head; then this pointer moves to the merge commit.
The Model Router budget change in #927 is separate and shares no file with this one. Either may merge first in
December, whose budget has its own entry; #927 must be on `main` before 2027-01-01.

## Evidence

The changed tools' own tests passed locally. The branch CI runs the selected private checks. The gate reads its rule
from the pointer on `main`, so it applies to branches cut after this merge.
