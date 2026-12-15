# 发布 shows each unit against the desired state

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: dashboard, deploy-state

## Goal

Step 3a of the release controller: since CI releases nothing (`docs/history/handoff/2026-12-15-deploy-releases-everything.md`),
`checks.json` has no deploy jobs, so Home's 发布 page judged every unit against a CI run that released nothing and its
"发布" step always said nothing was due. It now reads `desired.json` too and judges each unit against the commit Deploy
releases it toward.

## Done

- `dashboard.ui.v1.ReleasesView` gains `desired` (`DesiredState`: controller on, the green run folded, units that run
  what it asks out of those it names) and `UnitRelease.desired` (the commit it is asked to run); both are output only,
  left out before the ledger has a desired state. `deploy_job` and `CiRun.selected`/`released` stay for older ledgers.
- `release-ledger.ts` reads `desired.json` (second, after `checks.json`; still one GET per tick) and keeps only commits,
  the run id and verdict codes. A document stored before this reads as one that has yet to read the file.
- `releases-view.ts`: a unit whose verdict is `due` is converging; `held` counts as in sync.
- Web: the units table compares with the desired commit (和期望比), and the release step counts converged units; the
  controller being off shows as waiting.
- `ui_check.json`'s answer is the desired-state shape.

- Opening 发布 reads the ledger first when the tree's last read is over two minutes old: the tree, then each changed
  file, at most `RELEASES_CALLS_PER_VIEW` (5) GETs (`VIEW_BUDGET`). The tick still makes one GET, so the page no longer
  trails the branch by up to two hours (the owner saw a 22:46 entry as the newest at 00:38 PT).

## Checks

- Bazel: `//dashboard/worker/test:release-ledger_test`, `//dashboard/web/src:src__views__ReleasesView_test`, worker
  and web lint and typecheck, `//dashboard/web:ui_check`, `//proto/tools:{lint,format,api_lint}_test`, and
  `bazel run //proto:breaking -- origin/main` (no breaking change).

## After merge

- Deploy releases Home; within five ticks the 发布 page lists each unit's desired commit and the release step reads
  "N / M 已收敛". The follow-up `handoff/deploy-controller-acceptance.md` carries the rest.
