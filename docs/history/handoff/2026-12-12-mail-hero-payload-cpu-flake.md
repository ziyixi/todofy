# Stabilize Mail Hero payload CPU test on fast runners

Branch: fix-mail-hero-payload-cpu-flake
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Removed synthetic per-request `structuredClone(mail)` overhead from the measured `fetch` handler in `mail-hero/cloudflare/test/cpu/payload-cpu.test.mjs` and deep-froze the fixtures at module startup so `buildPayload` immutability is still enforced strictly while measuring only production payload building.
- Raised `COLD_BOUND_MS` from `9.5` to `11.0` reference ms (keeping `WARM_BOUND_MS = 4.5` ms) to account for the documented fast x86_64 GitHub runner cold-vs-warm calibration ratio while still failing an injected 5 ms cold regression.

## Verification

- `bazel test --runs_per_test=3 //mail-hero/cloudflare/test:cpu_payload-cpu_test`
- `bazel test //mail-hero/cloudflare:lint //handoff:check`
- Privacy scan over public repository (`0 findings`).
