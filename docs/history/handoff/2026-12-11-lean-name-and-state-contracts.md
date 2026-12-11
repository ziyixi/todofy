# Hold the private-name guards, the release ledger and mail actions to Lean contracts

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `contracts/private-name-v1/`: what "names the private application" means at two levels (`substring`: any ASCII
  case, anywhere; `word`: no ASCII letter or digit on either side) and what a mask must leave; proves a masked text
  passes both. 1,545 cases built from synthetic name pieces (the name is never in the public contract or its cases;
  each test writes its own copy in). Scanners and masks that run them: the docs audit's Markdown scan
  (`.github/scripts/private_name_scan.py`, moved out of `docs_audit.py` unchanged), the handoff check's R8 and mask,
  and the merged-branch check's public log annotation. `test_private_name_guards.py` finds every public file that
  builds the name from pieces and requires it to be registered or waived (two waivers, ceiling 2).
- Fix: `handoff_check.shown`, used for branch and file names printed to the public Actions log, masked the name only
  as a whole word with `_` counted inside the word, so `<name>_fix` or `<name>lab.md` printed unmasked. It now masks
  every occurrence. R8 uses the private repository's `word` level (`_` ends a word).
- `contracts/release-ledger-v1/`: every call on the VPS release daemon's `Store` (create, checkpoint, hold, resume
  with an etag, reconcile with or without repair) with its answer and the whole ledger after it; proves at most one
  release is unfinished, a ready release stays ready, bodies never change, the deployed source moves only when the
  newest release finishes, retried creates change nothing, and the paired gate order. 300 traces (about 7,300 calls)
  replayed on a fresh SQLite `Store` in `//platform/tests/deployment:deployment_test_release_ledger_contract`.
- `contracts/mail-events-v1/`: Todofy's `allowed_actions` over every stored state, code class and canary flag, and
  where retry and dismiss move an event; `todofy/tests/unit:test_mail_events_contract` checks every case and that the
  vocabulary matches the contract.
- Backup deleters: `.github/scripts/test_backup_cleanups.py` finds every file that deletes from a backup bucket by its
  shape; each must be a cleanup's source, an executor of one, or another deleter with a reason in
  `contracts/backup-retention-v1/implementations.json` (three executors, one other deleter today).

## Remaining (next branch)

- Model budget: the Router keeps model-budget-v1 (budget.json, per-caller caps and in-flight limits, Gemini stop) and
  its gate.
- The private repository's path mask leaves the name in a printed segment such as `<name>lab` in 600 cases; it could
  run these cases in its own CI.
- Access and bindings contract (needs Cloudflare's path matching confirmed first); Tasks and Mailsort states (their
  state lives in D1 and Durable Objects, tested only in workerd suites); a monthly bill check against the Router's
  estimate.

## Evidence

- Each contract's exporter refuses cases that miss any planted broken implementation (private name: 9 scanner and 5
  mask mutants; release ledger: 9 broken ledgers; mail events: 6 broken rules). Hand mutations of the real code
  (`store.py` four ways, `vocab.py` three ways, the old `shown`) each failed the new tests.
- Local Bazel (cloud container): the new contract checks and tests, `//contracts:check`, `//tools/handoff:check`,
  `//tools:check` and `//.github/scripts/...` pass.
