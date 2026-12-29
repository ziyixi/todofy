# Scheduled runs

The scheduled runs of the owner's Claude project: which there are, how each records that it was done, which connector
tools it may use, who starts a missed one again, and how the weekly upkeep does four runbooks in one go. Seventeen a
week, few enough that a week without anyone's changes stays quiet (owner, 2026-12-22).

Only this set is the project's. The personal assistant's scheduled tasks have a registry of their own; GitHub
workflows are listed in [config/github-workflows.toml](../config/github-workflows.toml) and watched, like the server's
jobs and the Workers' schedules, by Home. No set starts, checks or makes up another's.

| Run | When (Pacific) | Runbook |
| --- | --- | --- |
| `private_review` | daily 09:37 | a private application's own review loop, in the private repository |
| `ops_fix` | daily 12:05 | the repair run's prompt, in the private repository |
| `dependency_upgrade` | Monday 13:23 | [Dependency upgrades](dependency-upgrades.md) |
| `weekly_upkeep` | Monday 14:47 | [the weekly upkeep](#the-weekly-upkeep): branches, CI health, rules, documents |
| `security_recheck` | first Monday of the month 15:29 | the security recheck, in the private repository |

The table is [tools/scheduled-runs/runs.toml](../tools/scheduled-runs/runs.toml); a changed time changes there and in
the project's scheduled task together.

## Begin, check, end

A scheduled task's "succeeded" only says that a thread opened. In December 2026 the model quota was out for four days,
21 runs were missed, and the list showed 15 of them as succeeded. So every run keeps a record with
[tools/scheduled-runs/runs.py](../tools/scheduled-runs/runs.py), in the project's shared folder
(`/mnt/project-files/schedule-state/`). `<link>` is the session's own link, as in its commits' `Claude-Session` line.

1. **First step:** `python3 tools/scheduled-runs/runs.py begin <run> --by <link>`. Go on only when it prints
   `RUN_DUE`; when it answers that the run is not due, done already or held by another session, end without a word.
   In a cloud session it first sets [what the run may use](#what-a-run-may-use) and prints `RUN_LIMITED` with a check:
   do that check before anything else. When it finds the tool, or when `begin` prints `LIMITS_NOT_SET`, end the run as
   `stopped` and tell the project's coordinator.
   When the tool itself fails, a broken record must not stop the work: do the run without it, looking back seven days,
   and tell the project's coordinator. Its limits are set all the same.
   `last_done` is when the last finished run began: "since the last run" in a runbook means since then.
   `first_this_month=yes` marks the month's first run.
2. **The two daily runs then check the others:** `runs.py check --by <link>`, before their own work. For each
   `RUN_START` line start that scheduled task once (`fire_trigger` with the task it names), however many of its slots
   were missed: every run picks up where its last one stopped. For `RUNS_WERE_DOWN` send the project's coordinator one
   sentence for the project chat: since when nothing ran, how many runs were missed, which were started again. For
   `RUN_TELL` send the coordinator the run and the reason. `RUNS_OK` needs nothing.
3. **Last step:** `runs.py end <run> --by <link> --result <result> --note "<text>"`, also when there was nothing to
   do. `changed`: something was merged, closed, reported or handed over. `nothing`: looked, and nothing needed doing.
   `stopped`: the run could not do its work (a tool refused, a check stayed red). A run that waits for CI ends when the
   wait is over, not before.
   The owner reads the note on the project's own page, beside when the run was last and when it is next: one or two
   plain Chinese sentences, first what it found, then what it fixed, or why it stopped. Say what it means for the one
   who uses the apps; leave out pull request numbers, codes and internal names. `end` refuses a note without Chinese or
   longer than 140 characters. Details belong in the pull request.

A slot without `begin` for an hour, or without `end` for twenty, counts as missed. A missed repair run is not started
again: Home wakes one itself when a repair waits, and the next run takes what is left. Two `stopped` in a row
are told to the coordinator. The check reads and starts only the runs of the table.

**A run Home woke** ([Home's design](../dashboard/docs/design.md#14-guardrails), Waking a repair run) is the repair run
outside its slot: its prompt arrives with a `<routine-fire-payload>` block. It is no slot of the table, so it calls
neither `begin` nor `check`, and Home's audit is its record. Its first step is `runs.py limit ops_fix`, which sets
[what it may use](#what-a-run-may-use) as `begin` does. Its last step is `runs.py end ops_fix --woken` with the same
`--by`, `--result` and `--note` as above, which only leaves the note for the page. The daily slot stays as the fallback
for a wake that never arrived.

## What a run may use

A run reads release notes, web pages and other text from outside with nobody watching, so it works with few tools: the
project's own (messages, reminders, its threads and memory) and the connector tools in its `connections` in
[runs.toml](../tools/scheduled-runs/runs.toml). `begin` writes that into the Claude settings of the run's own container
([limits.py](../tools/scheduled-runs/limits.py)): connections the run has no use for are hidden, and every other
connector tool answers `RUN_TOOL_REFUSED`. Other threads keep all of theirs, and outside a cloud session nothing is
written.

- A new step in a runbook that needs one more tool adds it to `connections` in the same change. A run never adds one
  for itself: it tells the project's coordinator which tool was refused and what for.
- `limited` in the record says whether the limits still held at the end. A container rebuilt halfway starts without
  them; `begin` with the same link sets them again.

## The weekly upkeep

One run on Monday afternoon does what were four runs a week and seven a day apart: it follows four runbooks in one
session, lands them in one pull request that pins the private half and leaves one report. Each runbook stays the
authority on its own scope, limits and Never list; this section replaces their branch names, trailers, reports and the
order of work.

1. **Begin** as above. Every part looks back to `last_done`, at most 28 days.
2. **Leftovers.** An open pull request of an earlier run (`claude/weekly-*`, or the older `claude/docs-*`,
   `claude/rules-*`, `claude/ci-health-*`) is finished and merged first, or closed with a one-line reason.
3. **Branches:** [branch hygiene](branch-hygiene.md). First, so that the files of stalled pull requests are free.
4. **CI:** [CI health](ci-health.md).
5. **Rules:** [rules audit](rules-audit.md).
6. **Documents:** [doc upkeep](doc-upkeep.md). Last, so that it also covers what the other parts changed.
7. **Land.** Branch `claude/weekly-<YYYY-MM-DD>` from `origin/main` in each repository that changes, one commit per
   part. The limits of the [minimal change contract](../.codex/README.md) count for each part's code by itself; the
   documents part changes Markdown only. A part that needs review goes into a draft pull request of its own. The
   public one, opened [with the command](ci-cd.md#opening-a-pull-request), pins the private branch
   ([a private change](ci-cd.md#a-private-change)). Squash-merge the public one when its head's `CI gate` is
   green ([Merging a green branch](ci-cd.md#merging-a-green-branch)). When one part keeps the checks red after one
   fix, take its commit out and leave it for the next week; the others land. The squash message ends with
   `Weekly-Upkeep: <date>` and the documents part's `Doc-Upkeep:` trailer.
8. **Report** once, only when the run changed something or proposed rules: `run_report` (run `weekly_upkeep`, `day`
   today's Pacific date), at most four plain sentences in Chinese, one for each part that has something to say, then
   「超出范围的建议：…」 or 「超出范围的建议：无」.
9. **End** as above.

## State and suggestions

These hold for every runbook of the table, whichever file a runbook was written for first:

- **State.** A Claude project run keeps its files in the project's shared folder:
  `/mnt/project-files/doc-upkeep/state.json`, `/mnt/project-files/branch-hygiene/state.json`, the records above. It is a
  network mount: read a file again about ten seconds after writing it. A Codex run keeps
  `private/ops/automation-state/<name>.json` in the private repository.
- **Suggestions.** A Claude project run sends its 「超出范围的建议」 and a 「规则候选」 that is not 「无」 to the project's
  coordinator (`message_coordinator`), in one message, each with its evidence and why the run did not do it. A Codex run
  records each with Personal MCP `inbox_add` (`kind: "suggestion"` or `"rule_candidate"`, the runbook's `source`,
  generic wording, a stable `dedupe_key`). Neither asks the owner anything, and neither widens what a run may change.
- **Open suggestions** in that inbox are the weekly upkeep's to follow up, in its CI part: `inbox_list`
  (`kind: "suggestion"`), then `inbox_resolve` with `done` and the pull request in `note` for each one that main has
  carried out, checked in the code. The others go to the coordinator with the run's own. It never approves or dismisses
  one.
