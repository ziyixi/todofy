# Anthropic SDK 0.137.0

Branch: claude/deps-anthropic-sdk-2026-12-14
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Weekly dependency run, dashboard 0.x minor: catalog `@anthropic-ai/sdk` 0.133.0 → 0.137.0 (used only by the Model
  Router's Claude provider), lock regenerated after the npm minor/patch group landed.
- Changelog 0.134–0.137 read. The SDK now depends on `@opentelemetry/api` and makes spans only when a global tracer
  provider is registered (the Router registers none); unknown stream events are tolerated instead of thrown; no
  public type the Router uses was removed. The SDK's `standardwebhooks` now dedupes with the catalog's 1.4.2.
- Model Router type check and unit tests run in CI with the rest of the gate.
