# Fleet and Home stop asking the Newsletter engine for its Notion counts

Branch: claude/project-thread-vy3bo2
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Why

Newsletter has written nothing to Notion since 2026-12-09; the copies of its issues go to the owner's notes. The writer
is deleted in two changes, because the engine's counts of unknown Notion writes cross three programs and each of them
refused an answer without those two kinds. This is the first change: the readers. The second one deletes the writer, its
settings and its checks from the engine.

## Done

- The platform observer (`platform/go/newsletter/monitor.go`) and the Fleet Worker (`fleet/worker/src/report.ts`) require
  four kinds of unknown records: `delivery`, `packets`, `interrupted_activities`, `workflow_attempts`. Another
  well-named kind is passed along and still belongs to the total, so the engine released today and the next one both
  pass.
- Fleet's `newsletter_side_effect_unknown` counts deliveries and packets only and has no `notion` metric. A policy rule
  that asks for unknown Notion writes alone therefore matches nothing, which is the safe side.
- Home's and Fleet's pages, their alert guides and the documents no longer speak of a Notion backup of Newsletter.

## Order

The Fleet Worker, Home and the observer must be live with this commit before the engine's change merges; otherwise Fleet
refuses the host's report and Home shows the server as missing.

## Checks

`//fleet:check`, `//platform:check` (its container test runs on GitHub), `//dashboard/worker:check`,
`//dashboard/web:check`, `//contracts/...`, `//tools/cloud-config/...`, `//tools/service-catalog/...`.

## Left

- The engine's own Notion writer: the next change on this branch.
- Home's signed operations channel to the VPS lists only the two Notion operations, which have answered
  `notion_disabled` since 2026-12-09. Removing it takes away an access path and an approved rule, so it is prepared as a
  change of its own and waits for the owner.
