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

For [alarms](assistant-switch.md#alarms), `schedule_next({channel})` replaces the first two steps. An explicit
channel limits due runs, owed runs and trials to that exact channel. [A reminder](#a-reminder) comes first, then the
task that expires soonest.
A missed run is made up at the next alarm in the same channel. A channel without
[fixed times](assistant-switch.md#fixed-times) gets [an alarm of its own](assistant-switch.md#alarms-by-task-time) for it
where the next one comes too late. Each continuation uses the original arguments,
including after a `schedule_finish` on another connection. A global alarm uses `schedule_next({})` throughout and
can take work across channels.

Two tasks are recorded by the server itself, from a call only they make, whatever their prompt says: the morning's full
`day_brief` and the full `ops_brief`. Both answer the start's fields as `schedule`. A task that uses one operations
connection alone ends its run there, so `schedule_finish` is on each. Who else reads a full brief is told to ignore the
field. Recording never fails the call it comes from.

## How a missed run is made up

Each task has a rule, set when it is registered:

| Field | Meaning | Default |
| --- | --- | --- |
| `grace_minutes` | Not started this long after its time: late, and owed | 30 |
| `valid_minutes` | Still worth making up until this long after its time, and never past its next time | By how often it comes, below |
| `make_up` | `rerun` (never started, failed, or silent for 90 minutes after its start), `rerun_unstarted` (only when it never started), `none` | `rerun` |
| `evidence` | The call that proves it runs: `checkin`, `day_brief`, `ops_brief` | `checkin` |

A stored task whose `evidence` is none of these reads as stopped, with its text and history kept. `schedule_set` can
switch it on again.

Where nobody set `valid_minutes`, a run ends by when the task comes next (`worker/src/slots.ts`, `limitsOf`):

- **Not by tomorrow** (weekly, monthly, once, the Friday run of a task on weekdays): 1500 minutes, so that the same alarm
  of the next day still makes it up. On the night the clocks go back it is an hour more, for that day has 25 hours.
- **By tomorrow** (daily): at the last [fixed time](assistant-switch.md#fixed-times) of the day it is handed out on, with
  an hour for that alarm to work through its tasks. In a channel without fixed times it is 720 minutes.

A time that someone set stays as it is, longer or shorter. `scheduled_tasks.valid_default` tells the two apart; in a row
an older release wrote it is null, and the time is one nobody set when it is the number every task was given then (720, a
reminder 1440). In a channel with fixed times, `grace_minutes` counts from the alarm that hands the run out, and one that
waited for that alarm never ends less than an hour after it. When the fixed times or the channel change, a run that is
still open waits for the next alarm there.

Only the newest run of a task is made up. Once the task is due again, an older one that was not done stays `missed`, also
one of the time the task had before a change, unless it was only waiting for its alarm: the new time then takes its place.
So no alarm hands out yesterday's and today's run of a daily task.

For a scheduler with one trigger per task, the next task that starts can offer another task’s owed run.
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
kept for 120 days, and each task's last done one for good.

`schedule_set(task, …)` adds, changes or stops a task where the registry is the only schedule. An omitted `channel`
keeps the existing channel; a new task then gets `own`, which is none. Both `schedule_set` and `schedule_next` use the
`schedule_sync` channel format of 1–64 ASCII letters, digits, underscores or hyphens. Home reads the same channel on each
task and can filter its view without changing dispatch. Moving a task keeps its assistant, watch start, runs and rule.
The move clears that task’s old trials so a new assistant has to prove it can run in the new channel.

A task's key is its own, not an assistant's. `assistant` is a short code for whose it is now, or null when that is not
known, which stops nothing. `assistant_take_over` moves it, and its past runs and rule stay. Only the assistant in charge
may report a list, so the last one's cannot stop or take back a task.

## A reminder

What the owner wants to hear once, on one day at one time, is a task that comes once: `schedule_set` with `at` (UTC) in
place of `cron`. It has its own answer to `once_at`; its cron only writes that minute down in the owner's zone.

- **A name is enough.** Without a text of its own, the run is told to remind the owner of what the name says; the answer
  of `schedule_set` shows those words as `work`. Under another name the text kept for it may be about something else: it
  is dropped and handed back (`text_dropped`). A run that starts more than seven minutes late is told the planned time
  and to say so.
- **In a channel with [fixed times](assistant-switch.md#fixed-times)** it has no alarm of its own. It is told at the first
  available alarm, with the planned time. The answer of `schedule_set` says when that is (`off_slot`).
  An alarm that already rang when the reminder was set cannot count. The same first alarm determines lateness and
  expiry. Renaming it or changing the make-up rule keeps that alarm. Setting a new time chooses one afresh.
- **It ends by itself.** It is over once it was told, or once it is too late: 25 hours after its time unless the caller says
  otherwise. From then on it is no longer `enabled`, asks for no alarm and starts no run, and a second start is told that
  it is done. A run that was cut off is told once more, so the owner hears it twice rather than never.
- **Its alarm**, in a channel without fixed times, has a `date` and the instant in UTC (`at`) in place of weekdays, and rings once. Where no other alarm of
  its channel rings within six hours, one more is asked for two hours after it, for a reminder that was missed
  (`worker/src/reminders.ts`). Its own alarm is not listed again once its time has passed. While it is still to be told
  after both, and no alarm of its channel comes in time, one is asked for ten minutes on. One set less than ten minutes
  ahead has another alarm five minutes after its time, because its own may ring too early to tell it.
- **Changed by its key.** A new `at` moves it, also after it was told; what it had missed is owed no more. `enabled: false`
  calls it off, and one whose time is past is switched on again only with a new `at`. While it is still to come, a call
  with another name and another time is refused: that is a second reminder, which needs its own key. A reminder never
  becomes a task that comes again, nor the other way round.
- **Not at once.** A task may start up to seven minutes early. A reminder that was set for a few minutes on waits at least
  half of them, because the run that set it asks for the next task at once.
- **Only `schedule_set` knows it.** `schedule_sync` neither stops nor changes one, and no other task is asked to fire it. A
  trigger left behind by one that was moved or called off is told to stop. When the assistant changes, reminders go along
  without a trial, and `assistant_take_over` answers with the alarms, because the new one has none of theirs yet. Any
  client but that of the assistant in charge is refused one, also one whose name says nothing: the answer with its alarm
  would go to the wrong place.
- **One trigger per task.** An assistant that works that way sets two one-time triggers itself, at `at` and two hours later;
  each begins with `schedule_start` and ends with `schedule_finish`. The second is told to stop once the first told it. An
  end without a start is not recorded: it is of the time the reminder was moved away from.
- **Room.** One that is over stays for 28 days. It then goes when the next task is added, by either call, and sooner, the
  oldest first, when the registry's 40 places are taken.

## The memory

What the owner decided, prefers or has under way, and whatever else the assistant should know about them, is kept in
[an app of its own](../../memory/README.md) and nowhere here.
An answer that starts work (`schedule_start`, `schedule_next`, the morning's full `day_brief`, the full `ops_brief`)
carries its list as `memory`: `{list, hint}`, read over the binding `ASSISTANT_MEMORY` (`worker/src/run-memory.ts`).
A run that nobody watches is the one most likely to forget to look, so it does not have to. `memory` is null when the
app does not answer within five seconds: the run goes on without it. The `/ops` connection gets none.

The daily newsletter gets a part of it (`context` in [the connection](connection.md)): the memories in force that are
marked for it (`newsletter`), at most 30, because their text leaves this account's systems. `mutes` holds the prefixes of
the reminder keys a memory silences, applied by the program that gathers the reminders, not by a model; of a memory that
has them without the mark, no text goes out.

Until December 2026 the owner's agreements were kept in this object. Its three tables for them stay in the live store,
unread; a restore leaves them out.

## Who reads it

Home reads the registry through the `AssistantRecords` entrypoint (`assistant.records.v1`,
[`records_service.proto`](../../proto/assistant/records/v1/records_service.proto)): the runs of the last 28 days. The
entrypoint also returns the current text of one registered task when the owner opens it. The registry response
never includes the text. The read does not execute the task, return older versions or consult a scheduler outside
this service. The tables are in the [backup](backup.md).
