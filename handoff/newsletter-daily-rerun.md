# Newsletter daily rerun

Branch: claude/project-thread-pnwtz7
Status: in progress
Updated: 2026-12-21

## Incident

The 2026-12-21 edition was not delivered. The 06:00 PT run ended without an edition while the Codex gateway, the
Router and then the runtime pair were being released from the same `main` commit (14:00:21Z to 14:03:55Z). The engine
drained at once when its own release began, so the run had already ended by then. The 07:00 to 09:00 invocations send
the same request key, got the same ended run back and stopped. The run's own error code is not read yet, so the
gateway replacement is the likely cause, not a proven one.

## Change

- `newsletter-trigger`: an ended run without an edition no longer closes the day. The next hourly invocation starts a
  fresh run under the date's next key, a bounded number of times. One delivery per date stays the guard.
- The editor waits out a model service that is away for a moment before any turn has started.
- A failed node says `unavailable` when the model service did not answer, not `handler_failed`.
- The console and the Notion journal count each of the date's daily keys as its scheduled run.
- `newsletter-daily` runs hourly until the evening.

## Merge and check

1. Merge on a green `CI gate`; the VPS release follows from Deploy.
2. Before the next hourly invocation, confirm the date still has no accepted delivery. The invocation then sends the
   edition once. Check for exactly one `provider_accepted` for the date.
3. Check that `workload_job_failed` and `newsletter_delivery_overdue` clear on Home.
