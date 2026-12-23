# The assistant's records

The registry of the scheduled tasks of the owner's assistant, in the `SubscriptionStore` object, on the main connection.
The scheduler's own "succeeded" is not evidence that a task was done. What the owner decided, prefers or has under way is
not kept here but in [the memory](#the-memory).

## Why a registry

The assistant's scheduled tasks run on a subscription. When its five-hour quota is spent at the time a task is due,
the run is rejected and nothing says so; a run that did start can end without its work done and still count as
succeeded. So each task says here that it starts and that it is done, and the registry works out from the clock what
is missing. Nothing has to be running to notice it, and a model is asked for two calls, never for the bookkeeping.

Only the assistant's own scheduled tasks belong here. The scheduled runs of the owner's Claude project keep records of
their own ([docs/scheduled-runs.md](../../docs/scheduled-runs.md)); the GitHub workflows and the apps' crons are watched
by Home. None of them is registered, started or made up from here, nor the other way round.

## How a run goes

1. `schedule_start(task)` is a run's first call. The answer has `go` (false when this run is done, under way or too
   late, or the task is [another assistant's](assistant-switch.md): the run stops and says nothing), `work` (the owner's
   text of what the task does, null while the prompt itself says it), `owed`, `sync_due`, the
   owner's [memory](#the-memory) and `instructions`, which say what to do with all of it. The instructions are served, so changing them needs a deploy
   and no new prompt.
2. The run fires each `owed` run once by its `trigger_id` and goes on with its own work.
3. `schedule_finish(task, outcome, code?)` is the last call, also when there was nothing to say.

An assistant whose scheduler is only [an alarm](assistant-switch.md#alarms) calls `schedule_next` instead of the first
two: it is handed its due and owed tasks one by one.

Three tasks are recorded by the server itself, from a call only they make, whatever their prompt says: the morning's
full `day_brief`, the ops round's `ops_checkin` (its start and its end; a check-in Home refuses records nothing) and
the full `ops_brief`. The first and the last answer the start's fields as `schedule`; the ops round is handed no owed
run, because its window on Home is short. Both operations tasks use their own connection alone, so `schedule_finish` is
on each. Who else reads a full brief is told to ignore the field. Recording never fails the call it comes from.

## How a missed run is made up

Each task has a rule, set when it is registered:

| Field | Meaning | Default |
| --- | --- | --- |
| `grace_minutes` | Not started this long after its time: late, and owed | 30 |
| `valid_minutes` | Still worth making up until this long after its time, and never past its next time | 720 |
| `make_up` | `rerun` (never started, failed, or silent for 90 minutes after its start), `rerun_unstarted` (only when it never started), `none` | `rerun` |
| `evidence` | The call that proves it runs: `checkin`, `day_brief`, `ops_round`, `ops_brief` | `checkin` |

An owed run is handed to the next task of the assistant that starts, whichever that is: by then there is quota again.
It is handed out once in 45 minutes until it starts, so a run fired into another empty quota is fired again later, and
a run starts at most twice. No credential is involved: the assistant fires its own task with its own scheduler tool.
An assistant can fire only the triggers of its own scheduler, so a task whose assistant is another one is left to that
one.

A run is `waiting`, `owed`, `running`, `done`, `failed`, `unfinished` or `missed`, judged at each read
(`worker/src/schedules.ts`). A task is watched from the first time it reports; before that nothing is known of its
runs, and that is not shown as missed.

## The list of tasks

`schedule_sync(channel, tasks)` takes one channel's complete list as the assistant's own scheduler has it, with the
cron as it is there (`CRON_TZ=<zone> <five fields>`, or five fields in UTC; read with
[croner](https://croner.56k.guru), at most hourly). A new task is registered, a changed one follows its new time from
then on, one the list leaves out is stopped. The assistant calls it after it creates, changes or stops a task, and when
a start answers `sync_due` (a week since the last one). `schedule_list` reads the registry. At most 40 tasks; runs are
kept for 120 days.

`schedule_set(task, …)` changes one task where the registry is the only schedule: a new one, another time, another rule,
or a stop.

A task's key is its own, not an assistant's. `assistant` is a short code for whose it is now, or null when that is not
known, which stops nothing. `assistant_take_over` moves it, and its past runs and rule stay. Only the assistant in charge
may report a list, so the last one's cannot stop or take back a task.

## The memory

What the owner decided, prefers or has under way, and whatever else the assistant should know about them, is kept in
[an app of its own](../../memory/README.md) and nowhere here.
An answer that starts work (`schedule_start`, `schedule_next`, the morning's full `day_brief`, the full `ops_brief`)
carries its list as `memory`: `{list, hint, tidy?}`, read over the binding `ASSISTANT_MEMORY` (`worker/src/run-memory.ts`).
A run that nobody watches is the one most likely to forget to look, so it does not have to. `memory` is null when the
app does not answer within five seconds: the run goes on without it. The operations round and its connection get none.

The daily newsletter gets a part of it (`context` in [the connection](connection.md)): the memories in force that are
marked for it (`newsletter`), at most 30, because their text leaves this account's systems. `mutes` holds the prefixes of
the reminder keys a memory silences, applied by the program that gathers the reminders, not by a model; of a memory that
has them without the mark, no text goes out.

Until December 2026 the owner's agreements were kept in this object. Its three tables for them stay in the live store,
unread; a restore leaves them out.

## Who reads it

Home reads the registry through the `AssistantRecords` entrypoint (`assistant.records.v1`,
[`records_service.proto`](../../proto/assistant/records/v1/records_service.proto)): the runs of the last 28 days. The
entrypoint only reads. The tables are in the [backup](backup.md).
