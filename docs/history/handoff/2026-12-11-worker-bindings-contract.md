# State the Worker binding rule in Lean and hold its checker to the cases

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `contracts/worker-bindings-v1`: `WorkerBindings.lean` states what this repository's configs and a private checkout's
  configs may bind (the rule of `.github/scripts/ops_bindings.py`), proves what it buys (only Personal MCP holds Home's
  agent entrypoint, each role once; only Home binds Home's Durable Object or an `Ops` entrypoint; a private Worker
  reports only as itself, binds only listed public entrypoints with listed props, never carries a public Worker's name,
  spends only private model budgets, writes backups only under free pairs, holds no public bucket or other Worker's
  object) and exports 572 worlds after checking that 30 broken checkers each flag a different set of configs on one.
- `//.github/scripts:worker_bindings_contract_test` runs `ops_entrypoint_findings`, `home_only_findings`,
  `private_findings` and `surface_findings` on every world and requires exactly the flagged configs.
- `test_wrangler_configs.py` checks the contract's premises on this repository: no private caller, private source or
  free backup pair is a public Worker's name.

## Evidence

- Lean proofs pass `check_lean.py` (20 theorems, axiom audit); the exporter writes the cases in about 2 s.
- The contract test fails on checkers that skip the public-name check for private targets, accept another role,
  allow a second report, accept nameless buckets, accept foreign Durable Objects or drop Home's exemption.
- Local Bazel: `//contracts/worker-bindings-v1:check`, `//contracts:check`, `//.github/scripts:check`.
