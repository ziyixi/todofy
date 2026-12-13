# Scheduled runs report what they may not change

Branch: claude/project-thread-179zs2
Status: in-progress
Updated: 2026-12-13

## Done

- Root AGENTS rule: scope limits what an agent changes, not what it says. Every final report ends with a
  「超出范围的建议」 section (or 「无」); sessions in the Claude project hand a non-empty one to the project's
  coordinator, which opens threads or tells the owner. No write scope widens.
- Doc upkeep runbook step 10 and dependency upgrade runbook step 8: each run lists what it saw but may not change,
  in its pull request description or report, and sends the list to the coordinator.
- Personal MCP: the morning brief relays a non-empty 「超出范围的建议」 tail of the review and run reports in one
  sentence; `run_report` and `graph_review_report` descriptions ask for the tail.
- Private: the runbooks of two private scheduled runs gain the same step (private pull request).

## Remaining

- Pin the private merge commit, then merge this pull request when `CI gate` is green.

## Merge order

Private pull request first, then this one with the gitlink on the private merge commit.

## Evidence

Local: docs and handoff checks, Personal MCP day brief tests.

## After release

The next scheduled runs end their reports with the section; the scheduled tasks' prompts name the step.
