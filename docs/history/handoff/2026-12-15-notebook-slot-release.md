# A private app's shared notebook slot frees itself after an interruption

Branch: claude/project-thread-2yjrfu
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- The private submodule pin moves to the commit where a private app's notebook runner proves a release from its CLI's
  own session record, retries an unconfirmed release in the background instead of waiting for the next submit, and
  its Worker keeps the runner's refusal code on the batch route. Its weekly data gate also reads an interrupted run
  that accounted for every security as an observation. Tests and evidence are in the private repository's own
  handoff.

## Merge order

The private PR merges first (merge commit); the pinned commit is then on the private main.
