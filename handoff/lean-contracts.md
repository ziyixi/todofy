# Hold backup cleanups and model admission to Lean contracts

Branch: claude/project-thread-d2m1za
Status: in-progress
Updated: 2026-12-11

## Done

- `contracts/backup-retention-v1/`: `BackupRetention.lean` states what any backup cleanup may delete (keep the current
  copy; delete only older ones; keep the newest `keep` complete copies; a pinning cleanup keeps the newest
  drill-proven copy), proves `silent_safe` (a quiet Home means a fresh complete copy and a restore-proven copy
  exist) and why rule 4 exists (a 30-copy bucket loses the proven copy when the next drill runs, a 7-copy bucket by
  day 8), and exports 433 scenes with each keep's `may_delete` list (`mayDelete_iff_ok` proves the list is the
  contract). The exporter refuses cases that miss any of six broken cleanups. Built with the shared `lean_contract`
  macro (stacked on the research clock PR, which adds it and Init's IR to `@lean_toolchain`).
- The platform gate (`gate_test`): `facts.py` turns every app.toml `[platform]` block, Storage's
  `BACKUP_ROLLING_RETENTION`, `implementations.json` and `exceptions.toml` into Lean data on every run; `Gate.lean`'s
  rules (`backup.registered`, `backup.checked`, `backup.proven-copy`, `backup.drilled`) must all be waived and every
  waiver still needed (`platform_holds` by `decide`). Ten waivers today: eight cleanups without a contract test and
  the two applications below.
- Contract tests: the shared kit's `applyRetention` (Home, Personal MCP, Storage) and Todofy's `expired_prefixes` run
  every scene. Both hold rules 1–3; neither pins the drill-proven copy yet.
- `.github/scripts/test_backup_cleanups.py`: every registered cleanup's source defines its function; every registered
  test reads the cases, looks up its own entry and gets the cases from its BUILD file.
- `contracts/model-budget-v1/`: `ModelBudget.lean` states the Router's admission rule (spend below the caller's cap
  and fewer than its in-flight limit running), proves the monthly bound `cap + k × M` for every order of calls, why the
  in-flight limit is needed and the account bound; exports admission cases.

## Remaining

1. Step 2 (next PR on this branch): contract tests for the other eight cleanups (Mailsort, Watch, Links, Tasks, Model
   Router, Mail Hero, Mail Hero's second copy, Storage's VPS copy), removing their `backup.checked` waivers; pin the
   newest drill-proven copy in the shared kit and the Model Router (drill records gain the passed backup's name),
   flip `pins_proven`, remove both `backup.proven-copy` waivers; a shape lint that every file deleting backup objects
   is a registered cleanup's source.
2. Step 3: model budget declarations in app.toml (total, each caller's cap, in-flight limit, per-call bound), a
   generated Router caller table, an exported admission function with an in-flight cap whose test reads the cases,
   and a budget gate like the backup one.
3. Register both contracts' checks in the rules registry once the code standards work lands it.

## Merge order

After the research clock PR (it adds `lean_contract` and the toolchain IR this branch uses).

## Evidence

- Locally with the official Lean 4.36.0: both contracts compile with warnings as errors; `check_lean.py` audits 12 and
  7 theorems on Lean's three axioms only; the exporter writes the cases; `gate.py` passes and fails with plain findings
  when a waiver is dropped or left unneeded. The shared kit's contract test passes on the real code and catches a
  copy that keeps one fewer (116 scenes); Todofy's passes.

## After release

- Nothing deploys: these are checks.
