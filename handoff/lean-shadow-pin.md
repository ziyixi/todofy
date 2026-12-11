# Pin a private application's shadow Lean check of its formal links

Branch: claude/graph-shadow-pin-179697858329135
Status: in-progress
Updated: 2026-12-11

## Done

- The private gitlink moves to the private PR that checks every formal link of a private batch application in
  Lean at the end of its twice-daily job, in shadow: the job fetches the pinned Lean release once to its data
  volume (sha256-checked), builds the application's rules library from its own ConfigMap, records each link's
  result in a cache table and reports counts. A failure there never fails the job, and nothing it finds changes
  the application's output.
- This branch starts from the toolchain PR's branch (`handoff/lean-rules-check.md`), whose `@lean_toolchain` the
  private tests use.

## Remaining

- Merge main once the toolchain PR has merged; re-pin to the private merge commit before merging.

## Merge order

After the toolchain PR and after the private PR.

## Evidence

- The private application's engine, deploy, rules and review tests pass locally against this toolchain.

## After release

- The private application's next twice-daily job downloads the toolchain once (about 950 MB) and reports its
  shadow-check counts on its owner status page.
