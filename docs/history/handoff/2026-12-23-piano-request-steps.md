# The piano app takes the plugin `tracing`

Branch: claude/piano-request-steps-1797989645
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

- The piano app came after the trace store's rollout and was the one Worker without the plugin. It has it now, wired like
  the others: its entry module installs the tracer, and each part of the daily backup is a step (`backup.<name>`).
- Its spans are not sent yet, as every Worker's are not: `[observability.traces]` stays off until the account has the
  destination ([what is left](../../../handoff/trace-store-first-release.md)).
- Checked: `//piano:check` and the service catalog's checks.
