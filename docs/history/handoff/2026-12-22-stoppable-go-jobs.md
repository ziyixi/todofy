# Stoppable Go jobs

Branch: claude/project-thread-vs9fxx
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `packages/go-jobkit`: `RunContext` ends the main's context on SIGTERM and waits a grace period for it to return, so a
  job can record a run the deadline stopped, as a Python job does when its signal handler raises. `RequestContext` stops
  with that context. `RequestOptions.Retryable` names the statuses to repeat (py-jobkit's `retryable`).
- `golang.org/x/text` is a direct requirement, visible to the private repository through `use_repo`: a private component
  moves from Python to Go and compares names in Unicode normal forms. The version is the one the lock already held.
- `github.com/dlclark/regexp2/v2` is a new direct requirement for the same component: its text patterns use lookaround,
  backreferences and Unicode word boundaries, which Go's `regexp` lacks.

`Run` and `Request` behave as before, so the one Go job in production (the KV store's backup) is unchanged.

## Next

The private component's own moves are in the private repository's handoff files. They need this change on `main` first.
