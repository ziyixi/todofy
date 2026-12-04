# Router prices cache writes of streamed Claude tool loops

Branch: claude/project-thread-fnpplh
Status: merged
Archived: 2026-12-04

## Done

- A streamed Claude message keeps message_start's `cache_creation` TTL split while message_delta updates
  `cache_creation_input_tokens` after server-tool iterations, so the usage check found the split inconsistent and left
  the cost unknown (seen on the first live research turn). The Claude adapter now completes a streamed split when it
  has no 1-hour write: the Router requests only 5-minute entries. Other mismatches and non-streamed usage are
  unchanged (still unknown when inconsistent).
- Test: a streamed tool loop whose total grows after message_start is priced with 5-minute writes; it fails without
  the change. Router tsc, eslint and vitest (211 tests) passed locally.

## Remaining

None on this branch. Live checks continue in `handoff/newsletter-claude-acceptance.md`.
