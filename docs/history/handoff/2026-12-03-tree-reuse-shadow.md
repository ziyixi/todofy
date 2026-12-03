# Tree reuse decision in shadow

Branch: claude/project-thread-gvj3gz
Status: merged
Archived: 2026-12-03

## Done

- `releases.py baseline` reads `CI_REUSE_MODE` (unset or empty = `sha`, `tree` is the only other value; anything else
  fails the step). It always emits `reuse_scope`, `reuse_run_id` and `reuse_run_url` (`none` and empty in `sha` mode).
- In the Changes job it also decides, read-only, which green branch run of the same tree main could reuse: an artifact
  name only nominates a run, which must be the same workflow, a successful branch push whose head commit has this
  tree and whose `CI gate` passed. `full` (same base) beats a newer `partial`. The decision goes to the step summary and
  to one `REUSE_SHADOW` log line; one 25 s budget bounds the lookup, and any error gives `REUSE_LOOKUP_FAILED`.
- `metrics.py reuse --runs N` counts the decisions, the minutes main would have skipped, and compares the Worker archive
  digests of main and the named branch run.

## Evidence

No release is selected. A live replay found the #230 branch run for its tree in about 3 s, and its 14 Worker archives
matched the main run's.

## After release

The evidence collection and the switch continue as the `tree-reuse-shadow-evidence` follow-up.
