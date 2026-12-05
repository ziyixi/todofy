# Claude sees the output limits its grammar cannot enforce

Branch: claude/project-thread-fnpplh
Status: merged
Archived: 2026-12-05

## Done

- Claude's structured outputs reject `minLength`, `maxLength`, `minimum`/`maximum`, `multipleOf`, `maxItems`,
  `minItems` above 1, `uniqueItems`, `min/maxProperties` and unlisted formats, so the Claude adapter drops them and the
  Router validates the answer against the caller's full schema afterward. The model never saw those limits, so an
  answer could fit the grammar and still fail validation (`MODEL_INVALID_ANSWER`). The first Claude Newsletter run
  (2026-12-05) lost one story's writer this way after a correction turn. Each dropped limit, and the original form of
  a loosened `pattern`, is now written into that schema node's description, as the Anthropic SDKs do; a `$ref` node or
  a non-string description is left as it was.
- Test: the schema translation test checks the description text for every dropped keyword, a kept description, a
  property named like a keyword, and `uniqueItems: false`. Router tsc, eslint and vitest (211 tests) passed locally.

## Remaining

None on this branch. Live checks continue in `handoff/newsletter-claude-acceptance.md`.
