Branch: deps/python-majors-20261219
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: dependencies

## Done

- Upgraded Python major dependencies in `pyproject.toml` and `uv.lock`:
  - `cryptography`: `50.0.2` → `51.0.1`
  - `kubernetes`: `36.0.3` → `37.0.3`
  - `pyarrow`: `23.0.1` → `26.0.1`
- Updated `platform`'s generic Kubernetes SDK client (`Client._request`, `DiscoveryClient._list`, `MetricsClient.pod_metrics`) and acceptance/unit tests for `kubernetes 37.x` (`param_serialize` → `call_api` → `response.read()` → `response_deserialize` with string status-code keys in `response_types_map`).

## Verification

- Local Bazel: `//platform:check`, `//newsletter:check`, `//codex-gateway:check`, `//packages/py-access:check`, `//packages/research-datasets:check`, `//tools/vps-bootstrap/...`, private research/web checks, `//tools/handoff:all`, `//.github/scripts:audit_test`.
