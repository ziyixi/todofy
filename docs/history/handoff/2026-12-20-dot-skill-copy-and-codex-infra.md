# Sync Dot Skill, Update Home Copy to Dot, and Add Codex Automation Infrastructure

Branch: feat/dot-skill-copy-and-codex-infra
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Unfroze and synchronized `personal-mcp/plugin/skills/personal-cloud/SKILL.md` with Claude's skill copy, adding `agent_inbox` tools (`inbox_add`, `inbox_list`, `inbox_resolve`), pure-polling Dot rules (`EVENTS_FROZEN = "true"`), and three-domain `/ops-owner` operations rules; added `agent_inbox` docs to `personal-mcp/claude/skills/personal-cloud/SKILL.md` and `personal-mcp/README.md`.
- Updated Home UI user-facing copy (`OpsCards.tsx`, `UsagePanel.tsx`, `labels.ts`, `ops-labels.ts`, `ItemsView.tsx` and unit tests) from "Duet" to "Dot" while preserving `OPS_POLICY` internal window keys.
- Updated `tools/branch-cleanup/cleanup.py` and `.github/workflows/private-check.yml` to cover automated `codex/<task>-` prefixes (`ops-fix`, `docs`, `deps`, `rules`, `ci-health`, `review`, `security`) while preserving manual interactive `codex/*` branches.
- Added `.codex/README.md` documenting Codex MCP isolation boundaries (for `.codex/**` guarded-path coverage in the follow-up private ops policy update).
- Updated root `AGENTS.md` and the five public automation runbooks (`doc-upkeep`, `dependency-upgrades`, `rules-audit`, `ci-health`, `branch-hygiene`) to use Codex scheduled automations, `codex/<task>-*` branches, `private/ops/automation-state/`, and Personal MCP `agent_inbox`.
