# Changing the assistant

The owner's personal assistant is replaceable: today it is one vendor's, tomorrow it can be another's. Everything it
needs is held here and served over standard MCP, so a new one is set up by reading, and changing back is the same act.

## How to switch

1. The owner adds the three connections to the new assistant and signs in. Only the owner can: each vendor puts it in
   its own settings page, and the login is Access's. The server knows a connection by its address, so any name will do:
   ChatGPT refuses "Personal Cloud", and it is "Todofy Cloud" there.
2. The owner tells it: **「你来接手做我的个人助理：调用工具 assistant_setup，照着做。」** It keeps the skill,
   reads the memory, sets its alarms and calls `assistant_check` after each step, which names what is still missing.
3. Its alarms hand it one trial of each scheduled task ([trials](#trials)), while the last assistant goes on doing the
   real ones. When every one was finished, it asks 「要现在换过来吗」.
4. On the owner's yes it calls `assistant_take_over`. The tasks it finished a trial of are its own from that moment, and
   the last assistant's runs of them are told to stop when they start. A task it could not do stays where it was; one
   that is stopped goes along untried, and so do the reminders. The answer has the alarms once more: it sets the missing
   ones at once, because the owner may have asked for a reminder since it set its own.
5. The owner may pause the last one's scheduled tasks, which only saves their quota. Nothing is deleted.

To go back, say 「你来接手，全部换回去」 to the other one: it calls `assistant_take_over` with `all`, and every task is its
own again at once. No deploy, no file change and no button is part of it. What stays by hand is signing in, the vendor's
connectors to other services, and one message to each assistant. Three things belong in them (seen on 2026-12-23):

- The one that takes back turns its own paused tasks or alarms on again, and compares them with the alarms in the answer,
  as above. A Claude project session can pause them, not start them.
- A task that moved is watched from then on. An assistant whose scheduler holds the task's own prompt lets that prompt
  begin with `schedule_start` and end with `schedule_finish`; else each run counts as missed and is started once more.
- The one that hands over stops its alarms. One that still rings is handed a trial of every task that is no longer its
  own ([trials](#trials)).

## Alarms

The registry holds the schedule and each task's text. `assistant_setup` lists each enabled task's `channel`. `alarms` is
the complete list: for each entry, there is one alarm in that channel with the entry's time, zone, days and exact
`prompt`. One that matches stays, a missing one is set, and any other alarm that calls `schedule_next` is stopped. Two
channels need separate alarms even at the same time. The `tasks` of an entry only say what it is for.

### Fixed times

An alarm asks what is due, and the registry answers, so an alarm need not know its tasks. A channel can have fixed times
(`slots`, table `channel_slots`, `worker/src/slots.ts`): then `alarms` has one entry for each of them, every day, and
nothing else. No alarm of that channel rings on some weekdays only, once, or only for missed runs, and a new, changed or
stopped task changes none of them. What is done on which day is in the tasks' own crons.

- **Read and changed.** `schedule_list` and `assistant_setup` show `slots`. `schedule_slots_set(channel, times)` sets the
  whole new list of one channel, as `HH:MM` in Los Angeles time and at most 24, for the assistant in charge and at the
  owner's word. It changes no task. An empty list takes the fixed times away, and the channel's alarms follow its tasks
  again ([below](#alarms-by-task-time)). The times are data in the store and its backup. The code holds none.
- **A time between two alarms** is kept as it was given. The task is done at the next alarm, where it counts as on time.
  `schedule_set` answers with `off_slot`: the time, the `nearest` fixed time and the one it is `done_at`. A reminder is only
  offered times still to come.
  `assistant_check` names such tasks under `tasks_on_slot`. A task due up to two minutes after an alarm is still done at it.
- **Missed runs** need no alarm of their own: any later one of the channel hands them out, as long as they are
  [worth making up](assistant-records.md#how-a-missed-run-is-made-up).
- `alarms_one_chat` has the fixed times of all channels together, each once.
- **Releases keep clear of them.** Seconds after a change, the store writes the times of all alarms and tasks, never what
  they do, to `busy-times.json` in its bucket (`worker/src/busy-times.ts`). No release of this Worker starts from ten
  minutes before to ten minutes after one: it waits and goes on by itself
  ([CI/CD](../../docs/ci-cd.md#busy-times), which also has the way through for an urgent one).

### Alarms by task time

In a channel without fixed times, the alarms are worked out from the tasks.
In one channel and zone, tasks due within ten minutes of the first share
the last time in that group. For example, 07:30 and 07:40 share the 07:40 alarm. A 07:41 task needs another one.

A missed run waits for the next alarm of its channel. Where none rings between 90 minutes after the task's time (a run
that was cut off counts as unfinished only then) and the end of its `valid_minutes`, `alarms` holds one more, two hours
after that time and marked `make_up`. A run that is not worth making up for two hours gets it halfway between those 90
minutes and its end. An alarm in another time zone does not count. A make-up alarm has the same prompt and says nothing
when nothing was missed. These come last in the list, so that an assistant with a limited number of alarms sets the
others first. A change of a task's time or rule can add or remove one. Where nobody set `valid_minutes`, they are worked out
with 720, and with 1440 for a reminder.

A task that comes once has an alarm with a `date`, which rings once ([a reminder](assistant-records.md#a-reminder)).

### What an alarm does

Each alarm calls `schedule_next` with its channel, works through the returned tasks one at a time and finishes each
with `schedule_finish`. After a `use` redirect, report the finish on the named connection and return to the original
connection with the same channel. A null task still carries `instructions`. Follow them and end the run, usually in
silence. Only an alarm may claim tasks. Use `schedule_list` to check progress from a conversation.

An assistant with a single conversation sets the times in `alarms_one_chat`, all with the top-level `alarm_prompt`,
which names no channel. A call without a channel can take work from **any** channel.
To set the alarms again, the owner tells the assistant in charge so; it reads `assistant_setup` and does step 5 alone.
Check the next natural runs and their message destinations. A successful
setup call alone cannot show where a message went.

A channel no task is in, for example after its last task moved elsewhere, is refused with `unknown_channel`: its alarm
has to go. One that has fixed times, or whose tasks are all stopped, stays silent. A task that was given no channel (`own`) gets no alarm by
channel and is handed to none, so `alarms` leaves it to `tasks_without_channel` and `assistant_check` names it under
`tasks_channel`.

`schedule_set` and `schedule_slots_set` answer with the updated alarms, again the complete list.

An assistant whose scheduler holds each task by itself, with a prompt of its own, still works: its run starts with
`schedule_start` and its list is reported with `schedule_sync` ([records](assistant-records.md)).
An assistant on alarms never calls `schedule_sync`: its list holds no task, and every task a list leaves out is stopped.

## Trials

Before a switch, `schedule_next` hands an assistant the tasks that are not its own yet, one trial each, with nobody
there to click: that is what a vendor's own test in a conversation does not show. A failed trial is handed out again by a
later alarm in the same channel, at least two hours on. `assistant_check` lists how each went.

The invitation to switch waits for successful trials of **all** enabled tasks still to be handed over, across channels.
It can recur during the 90 minutes after the last finish. A channel without enabled tasks always ends silently.

- A trial is not the day's run. It is kept apart (`task_trials`), so the last assistant's run is neither stopped nor
  counted twice, and the owner sees the trial's message marked 「试跑」.
- It writes only what the task's text itself says. The operations round is tried by reading `ops_overview` alone;
  `ops_checkin` refuses a trial before it reaches Home.
- It is finished with `schedule_finish` on the connection the task writes on, which shows that the vendor lets a run
  write there without asking.
- Changing hands or moving a task to another channel with `schedule_set` clears that task’s trials.

## The pattern

Anything the assistant uses follows these rules, so that it survives a change:

| Rule | How it is held |
| --- | --- |
| The assistant reads and writes only through Personal MCP's tools, never through a vendor's own API or file | One Worker, three connections ([Connection](connection.md)) |
| Every text it works from has its source here; what the assistant keeps is a copy | Below |
| How to act on an answer travels with the answer (`instructions`), not in a prompt | `day_brief`, `schedule_start`, `assistant_setup`; Home serves the operations prompts |
| A tool, a text or a page calls it 「助理」, never a product's name | `worker/test/skill.test.ts` for the skill; review for the rest |
| Who calls is told by the server from the client's own name in the MCP envelope, never by an argument | `worker/src/assistants.ts` |
| A scheduled task is one assistant's at a time | `scheduled_tasks.assistant`, moved by `assistant_take_over`; another one's run of it stops |
| A task that runs moves only to an assistant that has shown it can do it unattended | `task_trials` |
| What only one vendor can do is used only where the work is still done without it | A scheduler is asked for an alarm at a time of day, nothing more |

An app gives the assistant a tool by naming one of its own API's methods in a table; there is no code to write
([an app's tools](../../tools/assistant/README.md)). A new hand-over, such as an app that needs data from a service only
the assistant can read, is such a tool and a step in a task's text. It needs nothing from the vendor beyond MCP and its
own connector to that service.

## What is held where

| What | Source | On a change |
| --- | --- | --- |
| Tasks, mail, notes, Watch, Recall, Work, plans | The apps, through the tools | Nothing to do |
| The skill | [`plugin/skills/personal-cloud/SKILL.md`](../plugin/skills/personal-cloud/SKILL.md) served by `assistant_setup` (part `skill`). Read details with `guide` from [shared topics](../plugin/guides.md) and each app's `assistant/guide.md` | Copied; `assistant_check` tells an old copy by its version line |
| What the assistant knows about the owner, and what the owner decided and prefers | [Memory](../../memory/README.md), through `memory_look` and `memory_save`; a scheduled run is handed the list | Nothing to do: the next one reads the same |
| When the alarms of a channel ring | `channel_slots` | The new one sets the same alarms from `alarms` |
| Which tasks run, when, whose they are, and their history | `scheduled_tasks`, `scheduled_runs` | `assistant_take_over` moves them; the history goes on |
| What each task does | `task_texts` (`schedule_list` with a task, `schedule_text_set`) | Handed to the run by `schedule_next` or `schedule_start` as `work` |
| The operations round's and briefs' instructions | The private policy, served by Home | Nothing to do |
| Which assistant is in charge | `assistant_terms` | `assistant_take_over` |
| Logins to other services (accounts) | Each vendor's account | The owner connects them again |
| The assistant's own memory and chats | The vendor | Lost, but for what is in Memory and Work |

`task_texts` holds the owner's own words, which may name accounts: it is private data like the memory, never in the
repository or a log. A text changes only when the owner asks in the conversation, every version is kept (the newest
20), and the next morning's brief names a changed one, so that a text that something else talked the assistant into is
seen and put back.

A task without a text is handed out as no trial, the operations round included, so it cannot move: `assistant_check`
names it under `texts_kept`.

## What stops a double run

A run is done once: whoever starts it second is told to stop while the first runs or once it is done. `holdsBack` also
stops a run whose task is another assistant's, when the caller is certainly not that one: a vendor the server knows, or
one that was in charge before. A client without a name, or with a name never heard of, goes on: a vendor that renames
its client must not stop the owner's tasks. The operations round matters most, because Home counts a second round in a
day as a fault and lowers the agent's mode; `ops_checkin` therefore refuses it before it reaches Home. The name is what
the client says of itself, so it only divides the work. Access alone decides who may connect.

A task nobody ever reported on is nobody's, and holds nobody back. Scheduled runs of the owner's Claude project use none
of these calls and are never held back.

## What each vendor limits

Read from the vendors' own pages on 2026-12-22; read them again before a change.

| | Claude | ChatGPT |
| --- | --- | --- |
| Own MCP server | Custom connector, by the owner in the settings | Custom MCP server as a private plugin, by the owner on the web. The help page names Business and Enterprise/Edu; this account's own plan did use it on 2026-12-20 |
| Skill | Uploaded, or saved from the card the assistant shows | Part of the plugin, or an instruction to read `assistant_setup` first |
| Skills served over MCP | Not in scheduled runs | Planned |
| Scheduled tasks | Cron, at least an hour apart | By plan: 3 (Free, Go), 5 (Plus), 10 (Business, Edu), 15 (Pro, Enterprise) active; at most hourly; may start five minutes early or late |
| Start a task at once | Yes, by trigger id | Not documented |
| A write in a scheduled run | By the project's permissions | Asks by default, and the run waits; the owner sets each plugin to allow all its tools |
| Speaks up by itself | The built-in check-in and morning brief, turned off in the settings | A dot reads the connected apps by itself; pausing it does not stop its scheduled tasks |

- No page of OpenAI's says whether a dot's own schedules count toward the plan's number, or that a scheduled run may use
  a custom MCP server. This account's did on 2026-12-20. The trials show both.
- The MCP Skills extension (`io.modelcontextprotocol/skills`) would hand the skill over by itself. It is not used:
  neither vendor loads it in a scheduled run, and beside an uploaded copy the assistant would have two. Look again when
  both do.

References: [Claude connectors](https://claude.com/docs/connectors/building/authentication),
[ChatGPT custom MCP servers](https://help.openai.com/en/articles/12584461),
[ChatGPT scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt),
[plugin permissions](https://help.openai.com/articles/20001495),
[dots](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot).
