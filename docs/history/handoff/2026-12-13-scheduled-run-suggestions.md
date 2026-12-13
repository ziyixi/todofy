# Scheduled runs report what they may not change

Branch: claude/project-thread-179zs2
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Done

- Root AGENTS rule: scope limits what an agent changes, not what it says. Every final report ends with a
  「超出范围的建议」 section (or 「无」); sessions in the Claude project hand a non-empty one to the project's
  coordinator, which opens threads or tells the owner. No write scope widens.
- Doc upkeep runbook step 10 and dependency upgrade runbook step 8: each run lists what it saw but may not change,
  in its pull request description or report, and sends the list to the coordinator.
- Personal MCP: the morning brief relays a non-empty 「超出范围的建议」 tail of the review and run reports in one
  sentence; `run_report` and `graph_review_report` descriptions ask for the tail.
- Private: the runbooks of two private scheduled runs gain the same step (private pull request, merged).
- The ops round, which runs in Duet with only the `ops` connector: `ops_checkin` end takes at most three
  `suggestions` (ShortText, `OPTIONAL`); Home keeps the newest 24 in the `state` document `ops_suggestions`
  (`dashboard/worker/src/guardrails/suggestions.ts`), shows a round the last week's as `recent_suggestions` in
  `readOverview`, and hands each once to the next `ops_fix_list` (`suggestions`), whose run passes them to the
  project. The audit counts them and never holds their words. Home design §14 "Suggestions"; Personal MCP's
  `ops_checkin` takes them only with an end. The private prompts (round v6, fix run v6) came in a second private
  pull request, merged first and pinned here, so the served prompt ships with Home's code.

## Merge order

Private pull requests first, then this one with the gitlink on the private merge commit.

## Evidence

Local (Node 26, no Bazel): Home unit suite 831 OK, Home workerd `ops-agent` and `ops-home` suites OK, Personal MCP
unit suite 162 OK and workerd `ops-gate` OK; `tsc`, ESLint and Prettier clean on the changed files; `buf format`
and `buf lint` clean. Docs and handoff checks clean. Branch CI found one API linter finding (the new request field
needed a field behavior), fixed before merge.

## After release

The next scheduled runs end their reports with the section; the scheduled tasks' prompts name the step. After
Home's release, an ops round's end check-in may carry suggestions and the next fix run passes them on.
