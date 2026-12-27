# Alert redesign: the last proto cleanup that is left

Updated: 2026-12-26
Area: newsletter, proto
Check: agent: old-only config-sync fields are retired from `proto/fleet/telemetry/v1/host_report.proto` and `proto/newsletter/ui/v1/source_catalog.proto`

Home's brake, the plan switch, undo, the old `guard` / `GuardState` / `GuardLevel` fields (#1460), and Newsletter's
settings migration to Flux (#1459, #1462, and volume/branch retirement) are done. Only one follow-up PR remains:

1. **Retire old-only config-sync proto fields.** Mark the legacy poller fields on `NewsletterConfigSync` and
   `ConfigState` `reserved`, register them in `proto/retired.json`, and regenerate schemas/fixtures (hold merging
   until the weekly training freeze ends).

Not part of this and to be kept: the routes of the other model provider, Batch code, `agent_inbox`, ChatGPT sign-in and
the `codex/*` guard.
