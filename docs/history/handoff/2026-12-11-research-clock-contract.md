# Hold research data clocks to a Lean contract

Branch: claude/project-thread-6nqoll
Status: merged
Archived: 2026-12-11

## Done

- `contracts/research-clock-v1/`: `ResearchClock.lean` states the SEC filing-date, public-instant and decision rules,
  the collector's exit contract (filing date on an open EDGAR day, not before acceptance; EDGAR's own date wins, the
  general rule only infers a missing one, because some forms accepted until 22:00 keep that day) and the consumer's
  entry contract, proves they compose into no lookahead (`no_lookahead`), that a contract-keeping row is public on
  its filing date (`public_on_filing_date`, the collector's quality summary check), and that comparing the
  acceptance instant alone breaks the entry contract on any weekday NYSE trades while EDGAR is closed
  (`acceptanceConsumer_breaks`). `calendar.txt` lists the NYSE and EDGAR weekday
  closures for 2013–2031, with the SEC announcements behind the closures no holiday rule produces. `README.md` has
  the rules, cases and versioning.
- `tools/bazel/lean/defs.bzl` `lean_contract`: `<name>_proofs` (compile with warnings as errors, refuse declared
  axioms, `implemented_by`, `extern`, `unsafe` and `debug.*` options, audit every theorem's axioms against
  `propext`/`Quot.sound`/`Classical.choice`), the cases genrule (`lean --run`, stamped with the statement's SHA-256 by
  `export_cases.py`) and the test suite of proofs plus `implementations`. `test_lean_tools.py` covers the scans and,
  with the toolchain, that `sorry`, `native_decide` and a narrower axiom list fail; it is in `//tools:check` (CI
  runs only tests under a `:check`, and it was in none).
- `@lean_toolchain` keeps Init's compiler IR (`.ir`, `.ir.sig`, about 20 MB): without it `lean` cannot compile a
  definition that reuses one of Init's specializations (the contract's `List.contains` did), so neither the compile
  check nor `lean --run` worked on the trimmed toolchain.
- The research datasets SDK runs all 49,672 cases (2014–2030) in `tests/test_clock_contract.py`: filing date and
  public instant (row and vectorized, with and without `filing_date`), the as-of join on a frozen calendar (the first
  usable session reads the row, the session before does not), the holiday helpers against the contract's closures,
  and three broken copies of the rules (17:31 cutoff, no Columbus Day, no 06:00 floor) must fail. `clocks.py` gained
  the EDGAR closures by mourning and executive order and NYSE's unscheduled closures; before that the SDK disagreed
  with 104 cases. The SDK version stays 2.9.0 (frozen data and bundles are unchanged; README says so).
- `contracts` visibility ceiling 3 → 4: the cases are public because the private application's tests read them.
- `tools/clock-reads`: `check_clock_reads.py` finds every read of a raw clock name (`accepted_at`) per function in a
  package's Python source and fails unless it sits in a function the package's `clock_reads.json` registers (one
  tested on the contract's cases) or within its baseline, which may only shrink; a stale registration fails too.
  `defs.bzl` `clock_reads_test` runs it here and in the private repository (`check_clock_reads.py` is public:
  `tools/clock-reads` visibility ceiling 1). The SDK registers `release_features._sec_public_series` (now also run
  on every case) and baselines 7 older sites: FamilySpec part clocks (date pruning only), two diagnostics, the event
  store's fact clock and three frozen feature-group paths that compare raw acceptance with the decision
  (`build_llm_filing_semantics`, `build_embedding_peer_spillover`, `_embedding_index`).

## Remaining (next branch)

- The private application's PR (collector and model tests read the same cases; the model code moves to the public
  instant; its model package runs `clock_reads_test`) and the pin that runs those tests here.
- New SDK feature-group versions that time filings by the public instant, so the frozen builders' baseline entries
  can go (the 2.8.4 builder sources are pinned by operator hashes, so this is a new version, not an edit).

## Merge order

After the Lean toolchain PR (merged; this branch is rebased onto main). Before the private application's PR that
reads the cases.

## Evidence

- Locally on Linux x86-64 with the toolchain trimmed the same way: `check_lean.py` on the contract (13 theorems,
  only `propext`/`Quot.sound`), `test_lean_tools.py` (11 tests), the exporter (49,672 cases, about 5 s), and the
  SDK's 317 tests with the locked pandas 2.3.3 / numpy 2.5.4 / pyarrow 22.0.0 all pass.
- With `clocks.py` as on main, `test_clock_contract.py` fails five tests (104 case mismatches, both closure lists).
- `test_check_clock_reads.py` (9 tests) passes; the SDK's `clock_reads.json` passes as committed.
- CI on the branch (be9ed9b): `//contracts/research-clock-v1:check_proofs`, the SDK's `test_clock_contract` and
  `clock_reads_test`, `//tools/bazel/lean:test_lean_tools` and `//tools/clock-reads:test_check_clock_reads` pass.
