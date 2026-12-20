Branch: infra/mcp-access-token-2h
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: personal-mcp

## Done

- Raised `oauth_configuration.grant.access_token_lifetime` from `15m` to `2h` in `infra/access.tf` for all three Personal MCP Managed OAuth Access applications (`personal-mcp`, `personal-mcp-ops`, `personal-mcp-ops-owner`), keeping `grant.session_duration = "8760h"`.
- Updated `.github/scripts/test_personal_mcp_integration.py` to assert `access_token_lifetime = "2h"` on both the main and operations MCP Access blocks.

## Verification

- Local Bazel: `//infra/...`, `//.github/scripts:audit_test`, `//tools/handoff:all`.
- Production convergence: applied automatically via `Personal cloud reconcile` + `Infra auto apply` after merge (in-place update, zero replacements/deletes).
