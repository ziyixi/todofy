# Collect the tree reuse shadow evidence

Branch: none
Status: follow-up
Updated: 2026-12-03

## Done

Every `main` push's Changes job decides, read-only, which green branch run of the same code tree it could reuse, and
logs it as one `REUSE_SHADOW` line. `CI_REUSE_MODE` is unset, so the exact-SHA rule still decides what is reused.
Before the shadow landed, a live replay compared the Worker archives of two same-tree runs: 14 of 14 matched.

## Remaining

1. After about 20 main pushes, and within 7 days of them (artifact retention), run
   `python3 tools/bazel/ci/metrics.py reuse --runs 20`.
2. Switch only if most decisions are `full`, archive comparisons show 0 mismatches or invalid manifests, and no main
   run slowed by more than about 30 s. The switch is the next pull request: main acts on `reuse_scope`, image and
   extension publication keep their own run ids, and the docs and AGENTS rule say "same green tree".
3. Check on each main push meanwhile: Changes logs exactly one `REUSE_SHADOW` line, and Prepare private verification
   logs `NOT_COMPUTED`.

## After release

Archive this file in the pull request that switches main to tree reuse, with the report's numbers.
