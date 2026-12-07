# Newsletter writes stories with Sonnet; format failures get a specific correction

Branch: claude/project-thread-fnpplh
Status: merged
Archived: 2026-12-07

## Done

- Haiku 5.5 runs: 2026-12-06 published 2 of 6 selected stories (three writers failed `MODEL_INVALID_ANSWER` on both
  turns, one withheld); 2026-12-07 published 2 of 6 (one deep read, one brief; two writers failed the same way, two
  deferred). Discovery, selection and review had no failures. Owner's limit (2026-12-07): about $100 a month of API
  for every app together, with story quality no lower than the Sonnet run.
- Root cause of the writer failures: with web tools the writer schema is too complex for constrained decoding, so the
  Router sends it as a prompt note and validates afterwards. Haiku's answers had a stray closing brace after a complete
  object, or more `content.paragraphs` than brief mode allows; the correction turn only said "schema failed".
- Router: `jsonAnswer` keeps a complete JSON value followed only by stray `}`/`]`; `MODEL_INVALID_ANSWER` now names
  up to five innermost violations (instance pointer plus the validator's limit text, never answer content), e.g.
  `/content/paragraphs: Array has too many items (5 > 2).`
- Newsletter: the format correction turn carries that detail as `problems` and asks for each to be fixed (merge or
  drop items over a limit, no stray brackets). Story writing (`writer`, `repair_writer`) uses
  `settings.writing_model` (`NEWSLETTER_WRITING_MODEL`, default `claude-sonnet-5-5`); discovery, selection and review
  keep `settings.model` (`claude-haiku-5-5`). The editor reads the job from the usage purpose label, so usage records
  name the model each call used. Both models are frozen into the run snapshot (`inputs.model`,
  `inputs.writing_model`); an older snapshot keeps one model for every job. Preflight requires both in the Router
  catalog; the k3s manifest sets both.
- Tests: Router stray-bracket answers, violation detail on both Gemini and OpenAI paths; Newsletter correction with
  and without detail, purpose routing (writers on the writing model, review on the main model), no or blank writing
  model, snapshot, preflight. Router tsc, eslint and vitest (214) pass locally; Newsletter ruff passes, its suite runs
  in CI.

## Remaining

- Live checks (next runs: writers no longer lost to `MODEL_INVALID_ANSWER`, published count, cost on the provider
  bill) are tracked in `handoff/newsletter-claude-acceptance.md`.
