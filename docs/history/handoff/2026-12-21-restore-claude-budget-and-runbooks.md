# Restore Claude Primary Router Budget and Scheduled Maintenance Docs

Branch: feat/restore-claude-budget-and-maintenance-docs
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Summary

- Rebalanced steady-state `model-router/worker/src/budget.json` back to Anthropic as primary API provider (`anthropic: 100`, `openai: 15`, `gemini: 5`, `private-jobs.yield_anthropic_usd: 85`) while keeping December 2026 caps (`anthropic: 115`, `openai: 60`, `yield_anthropic_usd: 95`) and preserving all OpenAI routes (`openai/gpt-6.2-sol`, `openai/gpt-6-luna`, `openai/gpt-6.1-terra`) and OpenAI Batch API support intact.
- Restored scheduled background maintenance runbooks (`docs/doc-upkeep.md`, `docs/dependency-upgrades.md`, `docs/branch-hygiene.md`, `docs/rules-audit.md`, `docs/ci-health.md`) to Claude scheduled runs (`claude/<task>-*`) while preserving Dot as the daily assistant/notification client (`agent_inbox` / `run_report`), preserving the minimal change contract, and preserving automated `codex/<task>-*` cleanup compatibility.
