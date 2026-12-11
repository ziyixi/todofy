# Pin a private application's shadow Lean check of its formal links

Branch: claude/graph-shadow-pin-179697858329135
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

## Done

- The private gitlink moves to the private PR that checks every formal link of a private batch application, and
  the conflicts among them, in Lean at the end of its twice-daily job, in shadow: the job fetches the pinned Lean
  release once to its data volume (sha256-checked), builds the application's rules library from its own ConfigMap,
  records each result in a cache table and reports counts. A failure there never fails the job, and nothing it
  finds changes the application's output.
- The private tests use the parent's `@lean_toolchain` (merged in #461).
- Re-pinned to the private merge commit.

## Remaining

- None in this repository; the private application's handoff carries its follow-ups.

## Merge order

After the private PR.

## Evidence

- The private application's engine, deploy, rules and review tests pass locally against this toolchain.

## After release

- The private application's next twice-daily job downloads the toolchain once (about 950 MB) and reports its
  shadow-check counts on its owner status page.
