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
- `docs/rules-audit.md` and AGENTS.md say who receives that run's findings: a Claude project run hands proposals and
  suggestions to the project's coordinator, a Codex run records them in the suggestions inbox as before.
- Nothing is removed: the other providers' models, routes and batches, the suggestions inbox and the `codex/*` guards
  stay.

## Merge order

The private changes merged first, once this branch was green on their head; then the pointer moved to the merge commit.
The public wording and the Model Router budget were in #927, which merged before this branch.

## Evidence

The private prompt tests, the ops policy generator's check and both handoff checks passed locally. The branch CI runs
the selected private checks and the `Private order` run.
