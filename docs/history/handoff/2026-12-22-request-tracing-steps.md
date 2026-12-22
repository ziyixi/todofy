# Request tracing: the steps of a forwarded mail

Branch: claude/project-thread-7spo8q
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: mail-hero, todofy

## Done

- The owner approved request tracing for every service on 2026-12-22: spans by the platform's own OpenTelemetry tracing
  and the official SDKs, a small store of our own with a daily backup, and an archive kept for a year.
- `packages/tracing` adds what the Workers runtime cannot know: which later run continues the same piece of work (`step`
  names the app's own opaque IDs) and the caller of a request from outside (`inject`, `extract`). It never waits, stores
  or sends, and a tracer that fails is ignored.
- Mail Hero names `mail.receive`, `mail.parse`, `mail.create_event` and `mail.deliver`; Todofy names `mail.accept` and
  `mail.summarize`.

## Evidence

- The real mail chain ran in Miniflare with the runtime's own exporter: one forwarded mail through both apps came back as
  one piece of work, and a store that answered errors or never answered changed neither results nor timing.
- By experiment with the same runtime: an Alarm starts a new trace, a Worker never adopts an incoming `traceparent`, and a
  step that throws is not marked as failed by the runtime, so `step` marks it.
- `bazel test //packages/tracing:check //mail-hero:check //todofy:check` passes.

## After release

- Mail Hero forwards and Todofy summarizes as before: their tiles in the console stay healthy after the release.
