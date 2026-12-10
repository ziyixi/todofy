# Shared code stays shared: reuse rule, copy ratchet and BUILD layering

Branch: claude/project-thread-b2kqyz
Status: merged
Archived: 2026-12-10

## Done

- AGENTS.md "服务隔离与共享代码": a second user moves code into `packages/` (runtime) or `tools/` (tests, build,
  deploy); a third copy is refused in review. docs/architecture.md says the same in English.
- `.github/scripts/test_shared_code.py` (run by `//.github/scripts:audit_test` with the other repository audits):
  - Copy ratchet: every catalog app, `packages/<name>`, `tools/<name>` and `proto/` is an owner. Lines of TypeScript,
    JavaScript and Python inside a 70-token run that another owner also has (comments ignored) are counted per owner,
    sources and tests apart, against `.github/scripts/shared_code_baseline.json`. `"enforce": false` for now: the test
    prints the totals and any owner above its baseline, and fails only on a malformed baseline or an owner that no
    longer exists. `python3 .github/scripts/test_shared_code.py --write-baseline` records new counts.
  - BUILD layering: BUILD and .bzl labels (including `$(location ...)`) of an app name no other app, shared code
    (`packages/`, `proto/`, `contracts/`) names no app, and the website names no shared package but `proto/`.
    Visibility grants are not dependencies. Two existing edges are listed exceptions with reasons (VPS bootstrap reads
    the Newsletter settings module; proto's schema golden test reads Todofy's committed schemas). This part is
    enforced now.
- Baseline at the start: 5,272 source lines and 3,197 test lines in copies; largest pairs mailsort+watch, mailsort+recall,
  recall+watch, dashboard+storage.

## Next

Carried by the next branch's own handoff:

- Step 2 (separate PRs): `packages/ops-kit` replaces the nine run-ledger copies (mailsort and watch first), each PR
  lowering the baseline; then set `"enforce": true`.
- Step 3: edge-auth front-door presets and `packages/worker-kit`.

## Evidence

Locally: `python3 -m unittest discover -s .github/scripts -p test_shared_code.py` passes (5 tests, about 6 s, about
260 MB peak); the synthetic cases find a planted copy and every crossing label kind.
