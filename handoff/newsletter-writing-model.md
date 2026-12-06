# Newsletter writes stories with a separate model

Branch: claude/project-thread-fnpplh
Status: in-progress
Updated: 2026-12-06

## Done

- The first Haiku 5.5 run (2026-12-06) cost $1.82 against $4.98 for the Sonnet 5.5 run, but published 2 of 6
  selected stories: three writers failed `MODEL_INVALID_ANSWER` on both turns. Discovery, selection and review had
  no failures. Writing and review (`writer`, `reviewer`, `repair_writer`, `repair_reviewer`) now use
  `settings.writing_model` (`NEWSLETTER_WRITING_MODEL`, default `claude-sonnet-5-5`); discovery and selection keep
  `settings.model` (`claude-haiku-5-5`). The editor reads the job from the usage purpose label already set around
  each call, so usage records name the model each call used.
- Both models are frozen into the run snapshot (`inputs.model`, `inputs.writing_model`); a snapshot frozen before
  this change has no writing model and keeps one model for every job. Preflight requires both models in the Router
  catalog. The k3s manifest sets both.
- Tests: writing purposes use the writing model, the others and unlabelled calls use the model, no writing model
  means one model, a blank one is a configuration error, the snapshot carries both, preflight fails when the writing
  model is missing. ruff format and check pass; the Newsletter suite runs in CI.

## Remaining

- Owner's choice on the model mix (decision posted 2026-12-06), then main CI, VPS release, same-SHA reconcile.
