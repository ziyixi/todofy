# Todofy's AI features declared, its core on the service framework, with fault tests

Branch: claude/project-thread-smqolc
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The mail summary, the day's summary and the day's picks are declared in `todofy/worker/ai/`
  ([ai-kit](../../../packages/ai-kit/README.md)). Todofy's own request building, answer checking and failure table are
  deleted.
- The core's build files are the framework's macros ([service-kit](../../service-kit.md)); `todofy/app.toml` declares every
  service the two Workers call. The gateway, and the scenarios that need both Workers, keep build files of their own.
- `todofy/faults/` runs the core's release bundle against its real SQLite object, D1 and R2 while something fails: seven
  tests for each AI feature, and a model that refuses for an hour, D1 refusing a mail or an answer, a crash after a mail
  was stored, a silent notes application, and a backup that fails with a silent second copy.
- They found one fault: a notes application that never answers held the core's only loop, and with it every mail, for
  ever. It gets 30 seconds now. The gateway waits no longer than app.toml says for the two applications behind the
  newsletter's routes either.
- The test kit calls a Durable Object that only another Worker binds, and takes a stream as an argument. A blank text is no
  answer in `packages/ai-kit`, as it is none for the Router.

## Evidence

- The old and the new code sent byte-identical requests for 216 synthetic questions (the three features, models, sizes).
- What differs on purpose: a model or a request the Router does not allow shows as `llm_request_rejected`, a caller's own
  limit as `llm_quota`; a refused request charges nothing; a subscription costs 0; an answer of the wrong form is asked of
  the backup models too; the reservation is about 110 tokens larger; the 3 MB cap on an answer is gone, because the Router
  has its own.

## Next

- After the release: a mail that arrives gets its summary, the next morning's two reports are there before the Newsletter
  asks, and the daily backup and its second copy are complete.
