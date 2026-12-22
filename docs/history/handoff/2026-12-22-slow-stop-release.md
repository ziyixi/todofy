# A release that waits for open work is not a failure

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

- A release of the Codex gateway stops the old Pod first, and the old one finishes its open conversations, for up to 45
  minutes (`stop_seconds = 2700`). Kubernetes calls a Deployment failed when nothing has moved for ten minutes, so Flux
  reported a failed release, and Home got a critical item about the gateway although it still answered.
- A Go service took a query on a method that reads a body and ignored it, where the Worker kit refuses it.

## Done

- `tools/service-catalog/vps_release.py` writes `progressDeadlineSeconds` for a service whose declared stop and start take
  longer than Kubernetes' ten minutes: the Codex gateway and the Newsletter. It is the same time Flux waits.
- Fleet goes by the gateway's health page: `codex_gateway_unavailable` only when it does not answer well. A release that
  has not finished stays `deployment_pending`.
- `packages/go-service` refuses a query on a method with a body, like the Worker kit.

## After the release

- The next gateway release shows at most `deployment_pending` in Fleet while the old Pod finishes, and its delivery job
  does not fail.
- This change releases the gateway and the Newsletter once more; not between 05:00 and 09:00 Pacific.
