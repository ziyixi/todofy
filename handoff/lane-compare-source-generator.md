# Compare Home's private inputs with the generator of the source Home is deployed from

Branch: claude/project-thread-enshmg
Status: in-progress
Updated: 2026-12-15

## Done

- `private-deploy.yml`, job `home`: a new step checks out the run's source (`needs.select.outputs.source`, the commit
  `home-artifact` builds Home's archive from and `home-deploy` releases) under `.lane/source`, only when the plan
  compares. Both `private-catalog` steps pass `generator-root: .lane/source` instead of `.`, the run's own commit.
  The Dashboard deploy already writes Home's catalogue with that source's generator (`worker-release.yml`,
  `.release-source`), so the comparison now sees the same fields the deploy writes: a newer trigger generator could
  add fields (an extra Home deploy) or drop ones the source still writes (a missed one). The cleanup's `rm -rf .lane`
  removes the checkout.
- Tests (`test_private_lane_workflow.py`): the catalogue steps' `generator-root` is `.lane/source`; a new static test
  ties the checkout's ref to `home-artifact`'s checkout and `home-deploy`'s `source_sha`, requires it before both
  catalogue steps, under `.lane/` and only when comparing; the checkout inventory now lists the home job's second
  checkout.
- Docs: `docs/ci-cd.md` (private catalogue paragraph and the `digest` reason).

## Remaining

- Merge once `CI gate` is green.

## Evidence

- Local: `test_private_lane_workflow.py` 32 passed; with the old workflow the new and changed assertions fail (4).
  The other modules that read this workflow pass except the 2 `test_private_release_workflow.py` failures that clean
  `main` shows in this container too (private history and diagnostics fixtures).

## After release

- The next private lane run that compares Home's inputs logs `PRIVATE_CATALOG_GENERATOR: .lane/source` in both
  generate steps and settles green.
