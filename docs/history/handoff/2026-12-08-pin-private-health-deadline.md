# Pin the private console health deadline fix

Branch: claude/project-thread-6dpc9w
Status: merged
Archived: 2026-12-08

## Done

- Pinned the `private` gitlink to the private commit (`5362dcb`) whose console Worker answers its public `/healthz`
  well inside Home's 10 s probe deadline. Home's console tile had been recording `timeout` on its half-hourly probe
  because the health route waited on a slow owner status read. Details stay in the private repository's archived
  handoff.

## Verification

- The private shards of this PR's `CI and deploy` run build and test the pinned private sources.
- After release, the anonymous `GET https://quant.ziyixi.science/healthz` should answer in about a second on every
  probe, including the first after five idle minutes.
