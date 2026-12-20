Branch: deps/minor-patch-20261219
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: dependencies

## Done

- Upgraded routine minor/patch dependencies from Renovate Dependency Dashboard (`#563`):
  - **npm catalog (`pnpm-workspace.yaml`, `pnpm-lock.yaml`)**: `@base-ui/react` 1.10.0, `@cfworker/json-schema` 4.1.9, `@dnd-kit/*` 0.5.4, `@modelcontextprotocol/server` 2.6.0, `@noble/hashes` 2.5.1, `@notionhq/client` 5.35.2, `@tanstack/react-query` 5.108.9, `@types/react` 19.3.4, `eslint-config-next` 16.5.2, `lucide-react` 1.93.0, `next` 16.5.2, `prettier` 3.10.3, `react-router` 7.18.8, `tsx` 4.23.16, `typescript-eslint` 8.76.0, `vite` 8.4.4.
  - **Python (`pyproject.toml`, `uv.lock`)**: `fastapi` 0.168.1, `mypy` 2.5.0, `openai-codex` 0.178.0, `pyyaml` 6.0.5, `ruff` 0.17.8, `scs` 3.4.0, `shellcheck-py` 0.12.0.1, `types-pyyaml` 6.0.12.20261216, `uvicorn` 0.58.0, `uv` required-version `0.13.17`.
  - **Go (`go.mod`, `go.sum`)**: `cloud.google.com/go/longrunning` v1.6.0, `golang.org/x/sys` v0.51.0 (with `go.sum` updated via `go mod tidy`).
  - **Data-plane cloudflared (`platform/k3s/newsletter/services-tunnel.yaml`)**: `2026.12.1` digest-pinned.
- Mechanical fixes required by the upgrades:
  - `mypy 2.5.0`: narrowed/cleaned 4 newly strict type checks in `.github/scripts/test_backup_cleanups.py`, `newsletter/scripts/evaluate_prompts.py`, `newsletter/src/newsletter/notion_api.py`, and `newsletter/tests/support/notion_content.py`.
  - `typescript-eslint 8.76.0`: removed unnecessary `as never` assertion in `proto/ts/http-client.ts`.
  - `@modelcontextprotocol/server 2.6.0`: send `Mcp-Name` whenever `params.name` is present (including `events/subscribe`) in `personal-mcp/worker/test/runtime/gate.test.ts` and `restore.test.ts`.
  - `@base-ui/react 1.10.0`: await deferred initial portal mount in `tasks/web/src/components/DateCalendar.test.tsx`.
  - `packages/planning-ui/src/review-board.css` + `tasks/parity/ui_lock.json`: fixed selector specificity ordering for `//tools/css:check`.

## Verification

- Local Bazel: 470+ core/tools/proto/packages/newsletter/codex-gateway/kv-store/platform/website/audit tests, 358 remaining app lint/unit tests, `//tools/css:check`, `//proto:lint`, `//tasks/parity:check_ui_test`, `//personal-mcp/worker/test:runtime_gate_test`, `//personal-mcp/worker/test:runtime_restore_test`, `//tasks/web/src:src__components__DateCalendar_test`, `//tools/handoff:all`, and 47 `@private//...` lint/ruff/typecheck tests passed.
