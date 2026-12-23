# Codex Session Policy

This directory holds repository-level Codex session policy notes and configuration. It is a guarded path
(`.codex/**` in the ops policy) so unattended fix runs may never weaken session tool boundaries.

## Minimal change contract · 手紧眼宽

- **L1.** An unattended run may merge a small fix within its existing authority once the required checks pass.
  Keep the current design and add regression tests for the cause. A fix run may change up to 6 existing
  non-test files and 250 lines, with no new non-test files. Including tests, the limits are 12 files and
  600 lines. Count additions plus deletions across both repositories, excluding handoff notes and their archives.
- **L2.** A new script, CLI, configuration option, environment variable, unused platform branch or change beyond
  the limits above needs human review. Do not auto-merge. Leave a draft PR where authorized and use `inbox_add`
  to send the owner or planner the evidence and decision needed. Keep review drafts out of later automatic merges.
- **L3.** Finding and documenting a race, a missing test or a wider design defect is valuable work. Report the
  evidence and the smallest reproducible case through `inbox_add` even when the fix is outside the run's scope.
  Keep these findings out of the current patch.

These instructions grant no additional tools. Runs without `inbox_add` use their existing handoff route.
CI checks fix sizes and added files. On `claude/weekly-*`, `claude/ci-health-*`, `claude/rules-*`,
`codex/ci-health-*` and `codex/rules-*` it also rejects new scripts under `tools/` or `.github/` whose filenames lack `test`. Reviewers still
assess changes to existing code for new concepts.

## MCP Isolation Boundaries

1. **Unattended fix runs (`codex/ops-fix-*`)**:
   - Connect ONLY to `mcp-ops` (with `OPS_ACCESS_SERVICE_TOKENS`, or in the scheduled run on the owner's Mac signed in
     as the owner) and call ONLY `ops_fix_list` and `ops_fix_report`.
   - Never connect to `mcp-owner` (`/ops-owner`), the main owner Personal Cloud connector, Gmail, Calendar, Drive,
     Notes, Tasks, Watch, or Recall.
2. **Unattended maintenance runs (`codex/docs-*`, `codex/deps-*`, `codex/rules-*`, `codex/ci-health-*`,
   `codex/review-*`, `codex/security-*`)**:
   - Authenticate to the main `mcp` host with `AUTOMATION_ACCESS_SERVICE_TOKENS`, which the Worker confines to
     `run_report`, `inbox_add`, `inbox_list`, `inbox_resolve` (`triaged`/`done` only), `graph_review_*`, and
     read-only `cloud_status` / `cloud_app_status`.
   - The [scheduled runs that Codex does on the owner's Mac](../docs/scheduled-runs.md#codex-does-the-runs) may instead
     use the connection the owner signed in to in ChatGPT (owner, 2026-12-23). They call ONLY `graph_review_*`,
     `run_report`, `cloud_status` and `cloud_app_status` there. The Worker does not enforce this list, because it sees
     the owner; their instructions and the app's per-tool approvals do.
   - Never access Mail, Tasks, Notes, Watch, Recall, Work, or `/owner/restore`, on either way in.
3. **Interactive Dot / ChatGPT sessions**:
   - Follow three-domain isolation: Daily Dot (`mcp` only), Ops Round Dot (`mcp-ops` only), and Ops Brief Dot
     (`mcp-owner` only).
