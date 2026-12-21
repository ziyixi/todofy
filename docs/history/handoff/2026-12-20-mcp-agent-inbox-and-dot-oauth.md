# Add Agent Coordination Inbox, Narrow Automation Token, and ChatGPT OAuth Access

Branch: feat/mcp-agent-inbox-and-dot-oauth
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Added `agent_inbox` (`inbox_add`, `inbox_list`, `inbox_resolve`) to `personal-mcp` (SQLite schema version 9, automatically backed up) and integrated open-item summaries into `day_brief` (`mode: "full"`).
- Added narrow-scoped `AUTOMATION_ACCESS_SERVICE_TOKENS` authentication on the main `personal-mcp` host, confining service-token callers to `run_report`, `inbox_*` (`triaged`/`done` only), `graph_review_*`, and read-only `cloud_status` / `cloud_app_status` while blocking `/owner/restore` and all personal data tools.
- Updated `infra/access.tf` to allow ChatGPT's hosted OAuth redirect (`https://chatgpt.com/connector_platform_oauth_redirect`) alongside Claude's on all three Personal MCP Access apps (keeping `EVENTS_FROZEN = "true"`), attached `personal_mcp_ops` service token policy to `personal-mcp-ops` only, and added `personal_mcp_automation` service token + policy + encrypted bootstrap handoff on `personal-mcp` only.
- Wired `AUTOMATION_ACCESS_SERVICE_TOKENS` and `personal_mcp_automation_bootstrap` through `app.toml`, `cloud-config`, `service-catalog`, `drift-desired.json`, `infra_guard`, `infra_state`, `platform_export`, and `cloud-bootstrap` with full unit and workerd runtime tests.
