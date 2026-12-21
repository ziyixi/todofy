# Pin the private default models and the neutral assistant prompts

Branch: claude/project-thread-3m0nmo
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

- Advances the private pointer over two private changes: the private applications' default models go back to the Claude
  model they used before 2026-12-20 ([details](2026-12-21-restore-default-models.md)), and the prompts Home serves and
  the owner's runbook say "assistant" (助理) instead of naming one client.
- Takes over the public half of #930, which only held the pin of the first change: `.codex/README.md` names the
  `claude/` maintenance branches next to the `codex/` ones.
- Nothing is removed: the other providers' models, routes and batches, the suggestions inbox and the `codex/*` guards
  stay.

## Merge order

The private changes merge first, once this branch is green on their head; then the pointer moves to the merge commit.
The public wording and the Model Router budget are in #927. The two pull requests share no file and merge in any order.

## Evidence

The private prompt tests, the ops policy generator's check and both handoff checks passed locally. The branch CI runs
the selected private checks and the `Private order` run.
