# Changing the assistant

The owner's personal assistant is replaceable: today it is one vendor's, tomorrow it can be another's. Everything it
needs is held here and served over standard MCP, so a new one is set up by reading, and changing back is the same act.

## How to switch

1. The owner adds the three connections to the new assistant and signs in. Only the owner can: each vendor puts it in
   its own settings page, and the login is Access's. The server knows a connection by its address, so any name will do:
   ChatGPT refuses "Personal Cloud", and it is "Todofy Cloud" there.
2. The owner tells it: **「你来接手做我的个人助理：调用工具 assistant_setup，照着做。」** It keeps the skill
   and the agreements, sets its alarms and calls `assistant_check` after each step, which names what is still missing.
3. Its alarms hand it one trial of each scheduled task ([trials](#trials)), while the last assistant goes on doing the
   real ones. When every one was finished, it asks 「要现在换过来吗」.
4. On the owner's yes it calls `assistant_take_over`. The tasks it finished a trial of are its own from that moment, and
   the last assistant's runs of them are told to stop when they start. A task it could not do stays where it was; one
   that is stopped goes along untried.
5. The owner may pause the last one's scheduled tasks, which only saves their quota. Nothing is deleted.

To go back, say 「你来接手，全部换回去」 to the other one: it calls `assistant_take_over` with `all`, and every task is its
own again at once. No deploy, no file change and no button is part of it.

## Alarms

A vendor's scheduler holds no task, only a few alarms with one prompt that never changes (`ALARM_PROMPT` in
`worker/src/alarms.ts`): call `schedule_next`, do what it hands out, call it again until there is nothing left. The
registry says what is due when, so it is the only schedule there is.

- `schedule_next` hands out one task at a time, with its text (`work`): of the assistant's own tasks the one that is due
  or was missed, the one that is worth making up for the shortest time first. A missed run is thus made up by the next
  alarm, whichever that is, and no scheduler has to start a task at once.
- `assistant_setup` works out the alarms from the registry: tasks due within ten minutes of each other share one. So the
  number of tasks is not bound by the number a vendor allows, and tasks belong at the same few times of day.
- `schedule_set` adds a task, changes its time or stops it, and answers the alarms needed from then on. A changed time
  that has an alarm needs nothing from the vendor.

An assistant whose scheduler holds each task by itself, with a prompt of its own, still works: its run starts with
`schedule_start` and its list is reported with `schedule_sync` ([records](assistant-records.md)).

## Trials

Before a switch, `schedule_next` hands an assistant the tasks that are not its own yet, one trial each, with nobody
there to click: that is what a vendor's own test in a conversation does not show. A failed trial is handed out again by a
later alarm, at least two hours on. `assistant_check` lists how each went.

- A trial is not the day's run. It is kept apart (`task_trials`), so the last assistant's run is neither stopped nor
  counted twice, and the owner sees the trial's message marked 「试跑」.
- It writes only what the task's text itself says. The operations round is tried by reading `ops_overview` alone;
  `ops_checkin` refuses a trial before it reaches Home.
- It is finished with `schedule_finish` on the connection the task writes on, which shows that the vendor lets a run
  write there without asking.
- Its trials are forgotten when a task changes hands: an assistant it was taken back from tries it again first.

## The pattern

Anything the assistant uses follows these rules, so that it survives a change:

| Rule | How it is held |
| --- | --- |
| The assistant reads and writes only through Personal MCP's tools, never through a vendor's own API or file | One Worker, three connections ([Connection](connection.md)) |
| Every text it works from has its source here; what the assistant keeps is a copy | Below |
| How to act on an answer travels with the answer (`instructions`), not in a prompt | `day_brief`, `schedule_start`, `assistant_setup`; Home serves the operations prompts |
| A tool, a text or a page calls it 「助理」, never a product's name | `test/skill.test.ts` for the skill; review for the rest |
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
| The skill | [`plugin/skills/personal-cloud/SKILL.md`](../plugin/skills/personal-cloud/SKILL.md) and each app's `assistant/guide.md`, joined by the build and served by `assistant_setup` (part `skill`) | Copied; `assistant_check` tells an old copy by its version line |
| What the assistant knows about the owner | [Memory](../../memory/README.md), through `memory_look` and `memory_save` | Nothing to do: the next one reads the same |
| What the owner decided and prefers for the scheduled runs | `agreements` ([records](assistant-records.md)) | Handed over with each run |
| Which tasks run, when, whose they are, and their history | `scheduled_tasks`, `scheduled_runs` | `assistant_take_over` moves them; the history goes on |
| What each task does | `task_texts` (`schedule_text_get`, `schedule_text_set`) | Handed to the run by `schedule_next` or `schedule_start` as `work` |
| The operations round's and briefs' instructions | The private policy, served by Home | Nothing to do |
| Which assistant is in charge | `assistant_terms` | `assistant_take_over` |
| Logins to other services (accounts) | Each vendor's account | The owner connects them again |
| The assistant's own memory and chats | The vendor | Lost, but for what is in Memory, `agreements` and Work |

`task_texts` holds the owner's own words, which may name accounts: it is private data like the agreements, never in the
repository or a log. A text changes only when the owner asks in the conversation, every version is kept (the newest
20), and the next morning's brief names a changed one, so that a text that something else talked the assistant into is
seen and put back.

A task without a text cannot be tried, so it cannot move: `assistant_check` names it under `texts_kept`.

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

## What the first two changes showed

The assistant was changed on 2026-12-20 and back on 2026-12-21, by hand. Each took a day and several releases, because:

- product names stood in Home's pages, the prompts and the runbooks (now 「助理」);
- the skill was kept twice and the copies had drifted by some 200 lines (now one file with a version);
- the scheduled tasks' times and prompts were in the vendor's account alone (now the registry and `task_texts`);
- what had been agreed went into the last assistant's own notes (now `agreements`);
- both assistants' tasks could run on the same day until one was paused by hand (now a task is one assistant's);
- a task was found not to work only once it was the new assistant's (now it is tried first).

What stays by hand is signing in, the vendor's connectors to other services, and one sentence.
