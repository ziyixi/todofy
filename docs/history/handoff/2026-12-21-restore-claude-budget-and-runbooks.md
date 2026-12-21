# Restore the Claude router budget, Claude's scheduled runbooks and neutral assistant wording

Branch: feat/restore-claude-budget-and-maintenance-docs
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

- **Budget.** `model-router/worker/src/budget.json` returns to Anthropic as the primary provider: `anthropic` 100,
  `openai` 15, `gemini` 5, total 110, `private-jobs` yields at 85. December's own entry is unchanged (`anthropic` 115,
  `openai` 60, yield 95). Every OpenAI route, price and the batch path stay.
- **Maintenance runbooks.** `docs/{doc-upkeep,dependency-upgrades,branch-hygiene,rules-audit,ci-health}.md` name the
  scheduled Claude runs and `claude/<task>-*` branches again. Automated `codex/<task>-*` branches are still recognised,
  and the minimal change contract (`.codex/README.md`) is unchanged.
- **Neutral wording.** Home's pages, the Personal MCP tool descriptions, `AGENTS.md` and the runbooks call whoever reads
  the briefs 「助理」 or "the assistant", so a change of client needs no copy change. The webhook protocol text, its tests
  and the dated verification records keep their product names.
- **One skill.** The two copies of the Personal Cloud skill (`personal-mcp/claude/…`, `personal-mcp/plugin/…`) are now
  byte-identical: both describe `agent_inbox`, the newsletter tools, the action notices in `day_brief`, scheduled
  reads only (`EVENTS_FROZEN`), and the operations brief.

## Not here

- The private applications' defaults and prompts change in the private repository, pinned by separate pull requests.
- The model settings the owner's pages store at run time are switched on those pages, not by a release.
- Uploading the new skill to the Claude account is optional: the briefs and operations rules are served by the tools.
