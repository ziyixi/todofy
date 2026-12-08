# Mailsort counts a comparison model's answers

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-07

## Done

- Why: the owner approved moving the per-mail model to Haiku only after a week of side-by-side answers (Duet
  brainstorm item E3). Mailsort's Shadow mode is global (it stops writing labels), so it cannot compare two models.
- `mailsort/worker/src/comparison.ts` + `pipeline.ts` (`compareBatch`): with the deployment var `COMPARISON_MODEL`
  (`claude-haiku-5-5` in wrangler.toml) every batch the selected Claude model answered goes once more to that model.
  Only counts per UTC day are kept (meta `comparison`, 14 days); the comparison answer never labels, stores or delays
  anything; its usage counts toward the Claude month; a failure counts as `failed`.
- `ops-status.ts`: Ops counters `comparison_7d_total`, `_agree`, `_p1_missed`, `_p1_extra`, `_failed`; Home labels
  them (`dashboard/web/src/lib/labels.ts`); contracts/ops-v1/IMPLEMENTATION.md lists them.
- `mailsort/docs/design.md` "Comparison model" and `mailsort/AGENTS.md`: the one exception to one request per batch.

## Evidence

- `mailsort/worker/test/core.test.ts` (comparison run: counts, model change, retention, counters) and
  `test/runtime/codex-pipeline.test.ts` (labels by the selected model alone, Router asked for the comparison model,
  Ops counters, a failed comparison counts as failed). Mailsort unit (221) and runtime (137) vitest pass locally.

## Remaining

- handoff/mailsort-comparison-acceptance.md.
