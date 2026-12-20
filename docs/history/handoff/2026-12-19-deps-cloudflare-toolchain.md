Branch: deps/cloudflare-toolchain-20261219
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: dependencies

## Done

- Upgraded the Cloudflare toolchain in lockstep in `pnpm-workspace.yaml` and `pnpm-lock.yaml`:
  - `wrangler`: `4.172.1` → `4.175.0`
  - `miniflare`: `5.20261207.1` → `5.20261210.1`
  - `workerd`: `1.20261207.1` → `1.20261210.1`
  - `@cloudflare/workers-types`: `5.20261207.1` → `5.20261210.1`
  - `esbuild` stays `0.28.2` (matching `wrangler 4.175.0`).
- Matched `workerd` and `@cloudflare/workers-types` to `wrangler 4.175.0`'s internal `20261210.1` pin so Bazel's `public_hoist_packages` keeps a single `@cloudflare/workers-types` copy.

## Verification

- Local Bazel: `//ui:check`, `//dashboard/worker/test:runtime_api_test`, `//personal-mcp/worker/test:runtime_gate_test`, `//mailsort/deploy:all`, `//recall/deploy:all`, `//todofy/worker:check`, `//newsletter-console/worker/test:runtime_cpu_test`, `//tools/cloud-release/...`.
- Merged last and alone per `docs/dependency-upgrades.md` §5; watched all Worker releases and production probes succeed.
