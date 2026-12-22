# Say who receives the rules audit's findings, and record the switch back to Claude

Branch: claude/project-thread-3m0nmo
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

- `docs/rules-audit.md` and AGENTS.md say who receives that run's findings: a Claude project run hands proposals and
  suggestions to the project's coordinator, a Codex run records them in the suggestions inbox as before.
- Takes over the public half of #930: `.codex/README.md` names the `claude/` maintenance branches next to the `codex/`
  ones, with [its note](2026-12-21-restore-default-models.md).
- The private halves are merged on the private `main`: the private applications' default models are back on the Claude
  model they used before 2026-12-20, and the prompts Home serves say "assistant" (助理) instead of naming one client.
- Nothing is removed: the other providers' models, routes and batches, the suggestions inbox and the `codex/*` guards
  stay.

## Merge order

The public wording and the Model Router budget were in #927, which merged first. This branch pinned the private commit
for the CI run that let it merge. Several pull requests were moving the pointer at the same time, and #949 already pins
a later commit of the private `main` that contains it, so this branch leaves the pointer alone and changes documents
only.

## Evidence

The run that pinned the private commit passed the selected private checks and `Private order`. Both handoff checks and
the privacy scan passed locally.

## After the release

Once the pointer on `main` contains the private change, check that Home serves the new prompt versions.
