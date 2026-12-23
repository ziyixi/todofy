# Research clock v1

When an SEC row may feed a research signal. The private application's collector produces the rows; the research
datasets SDK (`packages/research-datasets`) and the private application's model code consume them. The rules, both
sides' contracts and the proof that they compose live in one Lean file, [ResearchClock.lean](ResearchClock.lean);
the holidays live in [calendar.txt](calendar.txt). Nothing is generated from Lean: every implementation stays
hand-written and runs the cases Lean exports.

## Rules

- **Filing date.** EDGAR's own filing date is authoritative. Its general rule dates a filing accepted before 17:30
  New York on a day it is open with that day and any other filing with the next day EDGAR is open; some forms accepted
  until 22:00 (Section 16 forms, for example) keep that day. Implementations apply the general rule only to infer a
  filing date a row lacks, which is never earlier than EDGAR's.
- **Public instant.** `max(accepted_at, 06:00 New York on the filing date)`.
- **Decision.** Signal session `T` is decided at 06:00 New York on the next NYSE session.
- **Collector's exit contract.** Every row's filing date is a day EDGAR is open and not before its acceptance day, and
  its public instant follows the rule above.
- **Consumer's entry contract.** Session `T` reads a row only when its public instant is at or before `T`'s decision.

`no_lookahead` proves that the two contracts together mean every row a session reads was accepted, and past 06:00
of its filing date, at its decision. `acceptanceConsumer_breaks` proves that comparing the acceptance instant alone
does not keep the entry contract on any calendar with a weekday that NYSE trades while EDGAR is closed (Columbus Day,
Veterans Day, a closure by executive order). `public_on_filing_date` proves that a row keeping the collector's contract
becomes public on its filing date, the check the collector's quality summary counts violations of. The file's other
theorems state smaller properties of the rules.

Days are New York dates and instants are New York wall-clock minutes; converting to UTC stays with each
implementation's time-zone library. The cases use acceptance times from 06:00 on (06:00, 12:00, 17:29, 17:30,
17:31, 18:15, 21:59, 23:59 of every day), which daylight saving never makes ambiguous.

## Calendar

`calendar.txt` lists the weekdays without an NYSE session (`nyse`) and the weekdays EDGAR is closed (`sec`). These are
external facts; Lean does not judge them but makes every stage read the same list. The file names its sources for
closures that no holiday rule produces (days of mourning, executive orders) and the days that only look like
closures. A newly announced closure goes into `calendar.txt` first; every implementation's test then fails until its
own calendar agrees.

## Cases and checks

`bazel test //contracts/research-clock-v1:check` runs:

- `check_proofs`: the Lean file compiles with warnings as errors, declares no axioms and no code that runs other than
  what was proved, and every theorem rests only on `propext`, `Quot.sound` and `Classical.choice`.
- every implementation's test listed in [BUILD.bazel](BUILD.bazel) (`implementations`). The private application's
  tests read the same cases from `@personal_cloud//contracts/research-clock-v1:cases`.

`:cases` (`cases.json`, built, not committed) holds, for 2014-01-01 to 2030-12-31: the contract name, `statement`
(the SHA-256 of `ResearchClock.lean`), the closures and NYSE sessions in range, and one case per acceptance time with
its `filing_date`, `public_at` and `first_usable_session`, the earliest session whose decision may read it. The
exporter checks each case against the contract before writing it (that session reads the row and the session before
it does not). An implementation's test checks its filing dates, public instants and first usable sessions against
every case, its calendar against the closures, and that deliberately broken copies of its rules (cutoff at 17:31,
Columbus Day dropped, no 06:00 floor) fail.

Code that reads a filing's raw acceptance instant (`accepted_at`) instead of its public instant is how this rule
broke before, so each package that consumes SEC rows runs `clock_reads_test`
([tools/clock-reads](../../tools/clock-reads/defs.bzl)) on a `clock_reads.json` beside its BUILD file: every read of
`accepted_at` must sit in a registered function, one whose test runs these cases, or in the package's baseline of
older reads, which may only shrink.

The toolchain runs on Linux and macOS, x86-64 and arm64 (`@lean_toolchain`); these targets are skipped on other
hosts.

## Versioning

Changing a rule is a new contract version (`research-clock-v2`), with its own cases, while consumers move over.
Adding a closure to `calendar.txt` or widening the case range is not a rule change.
