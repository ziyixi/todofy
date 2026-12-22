# Split the whole-repository audit, name private tests near their timeout, and a lighter first Home tick

Branch: claude/project-thread-ckix7m
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `//.github/scripts:audit_test` is three targets, split by what a module reads: `ci_test` (the workflows, the CI and
  release tools, the root's files), `python_types_test` (mypy over the packages' Python) and `audit_test` (the rest, on
  every source). Every case still runs on every input it reads; a change that touches none of a target's inputs no
  longer runs it. A case of `ci_test` that lists the repository, or a directory its manifest leaves out, fails.
- `python_audit_files` (`tools/bazel/audit/audit_files.bzl`) is each package's third audit group, its `.py` files, and
  `//:repository_python_files` the whole of them.
- The private test summary lists every test whose slowest attempt used 90% of its Bazel timeout, by hash
  (`PRIVATE_TEST_NEAR_TIMEOUT`), as the public groups do. `docs/ci-cd.md` maps the hashes with the salt file.
- A Home tick reads each stored document once until it is written. The wire codec checks an answer's value rules once
  when a consumer reads and keeps it (`conformWire`), and reads only the fields a rule can refuse. No bound changed.

## Evidence

- `audit_test` finished last in 68 of the 93 branch runs of the week to 2026-12-21. Its cases take about 240 s of work;
  150 s of them read only the CI files and 28 s are mypy, so an application's TypeScript change now runs about 60 s.
- The isolate's first Home tick read 90% or more of its CPU bound in 14 of 76 runs of that week, at most 96%. Side by
  side on one machine (18 fresh isolates each): the codec's share fell from 10.8 to 8.9 ms and reading the documents from
  2.3 to 1.3 ms of about 45 ms. Most of the rest is code running for the first time in the isolate. Minifying the bundle
  changed nothing measurable.
- Home's tests passed with every document a tick holds frozen, so no code changes one in place.

## After the merge

- The weekly CI health run reads `TEST_BOUND` for "the isolate's first tick": the median should sit near 80% of the
  bound (85% before).
