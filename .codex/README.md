# Codex Session Policy

This directory holds repository-level Codex session policy notes and configuration. It is a guarded path
(`.codex/**` in the ops policy) so unattended fix runs may never weaken session tool boundaries.

## MCP Isolation Boundaries

1. **Unattended fix runs (`codex/ops-fix-*`)**:
   - Connect ONLY to `mcp-ops` (`OPS_ACCESS_SERVICE_TOKENS`) and call ONLY `ops_fix_list` and `ops_fix_report`.
   - Never connect to `mcp-owner` (`/ops-owner`), the main owner Personal Cloud connector, Gmail, Calendar, Drive,
     Notes, Tasks, Watch, or Recall.
2. **Unattended maintenance runs (`codex/docs-*`, `codex/deps-*`, `codex/rules-*`, `codex/ci-health-*`,
   `codex/review-*`, `codex/security-*`)**:
   - Authenticate to the main `mcp` host ONLY with `AUTOMATION_ACCESS_SERVICE_TOKENS`, which the Worker confines to
     `run_report`, `inbox_add`, `inbox_list`, `inbox_resolve` (`triaged`/`done` only), `graph_review_*`, and
     read-only `cloud_status` / `cloud_app_status`.
   - Never use owner OAuth tokens or access Mail, Tasks, Notes, Watch, Recall, Work, or `/owner/restore`.
3. **Interactive Dot / ChatGPT sessions**:
   - Follow three-domain isolation: Daily Dot (`mcp` only), Ops Round Dot (`mcp-ops` only), and Ops Brief Dot
     (`mcp-owner` only).
