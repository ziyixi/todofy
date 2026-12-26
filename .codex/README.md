# Codex Session Policy

This directory holds repository-level Codex session policy notes and configuration. It is a guarded path
(`.codex/**` in the ops policy) so unattended fix runs may never weaken session tool boundaries.

## Minimal change contract · 手紧眼宽

- **L1.** An unattended run may merge a small fix within its existing authority once the required checks pass.
  Keep the current design and add regression tests for the cause. A fix run may change up to 6 existing
  non-test files and 250 lines, with no new non-test files. Including tests, the limits are 12 files and
  600 lines. Count additions plus deletions across both repositories, excluding notes in `handoff/`.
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

1. **Unattended fix runs (`codex/ops-fix-*`)** use only the repair connection (`OPS_HOST`) with its existing
   service identity. Only `ops_fix_list` and `ops_fix_report` belong to a fix run. Never use the owner's operations
   connection, Personal Cloud, Gmail, Calendar, Drive, Notes, Tasks, Watch or Recall.
2. **Unattended maintenance runs** keep their `codex/docs-*`, `codex/deps-*`, `codex/rules-*`, `codex/ci-health-*`,
   `codex/review-*` and `codex/security-*` scopes. Use only the automation identity on the main connection.
   Stay within each run's grant for `run_report`, `inbox_add`, `inbox_list`, `inbox_resolve` (`triaged` or
   `done` only), `graph_review_*` and the read-only `cloud_status` and `cloud_app_status`. Never use owner OAuth
   tokens or access Mail, Tasks, Notes, Watch, Recall, Work or `/owner/restore`.
3. **Interactive sessions** use the connection for the task. Keep the assistant, the operations round and the
   owner's brief separate. Each has its own host and audience. The [connection guide](../personal-mcp/docs/connection.md)
   names the endpoint and the tools for each connection. ChatGPT sign-in and the existing branch protections stay in force.
