# The Codex gateway's port and Kubernetes' service variables

Branch: claude/gateway-port-1797954000
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The gateway reads the port it listens on from `CODEX_GATEWAY_LISTEN_PORT` (8080 without it). It read
  `CODEX_GATEWAY_PORT` since #1036, for the fault tests. Kubernetes sets that name in every Pod to the address of the
  Service `codex-gateway` (`tcp://<address>:8080`), so the program ended at its start and the release of 2026-12-22
  15:08Z left the gateway down.
- Every generated VPS workload has `enableServiceLinks: false`: no service reads those variables, and no later one can
  meet the same clash (`tools/service-catalog/vps_release.py`).

## Evidence

- `codex-gateway/tests/test_gateway.py` starts the server with the variables Kubernetes sets; with the old name the
  test fails with the production error (`invalid literal for int()`).

## After the merge

- The next Deploy releases the gateway, then Newsletter and its console, Todofy and Model Router, and once more the KV
  store and the shelf's converter, whose manifests changed. Check: Home shows the gateway healthy, and the issue of
  December 23 goes out.
