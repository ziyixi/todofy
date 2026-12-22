# Changing the assistant

The owner's personal assistant is replaceable: today it is one vendor's, tomorrow it can be another's. Everything it
needs is held here and served over standard MCP, so a new one is set up by reading, and changing back is the same act.

## How to switch

1. The owner adds the three connections to the new assistant and signs in. Only the owner can: each vendor puts it in
   its own settings page, and the login is Access's.
2. The owner tells it: **「你来接手做我的个人助理：读 Personal Cloud 的 assistant_setup，照着做。」** It keeps the skill
   and the agreements, creates the scheduled tasks and calls `assistant_check` after each step, which names what is
   still missing.
3. It asks 「现在换过来吗」. On the owner's yes it calls `assistant_take_over`. From that moment the last assistant's
   scheduled runs are told to stop when they start, and it reports its own list with `schedule_sync`.
4. The owner pauses the last one's scheduled tasks, which only saves their quota. Nothing is deleted.

To go back, say 「你来接手」 to the other one. No deploy, no file change and no button is part of it.

## The pattern

Anything the assistant uses follows these rules, so that it survives a change:

| Rule | How it is held |
| --- | --- |
| The assistant reads and writes only through Personal MCP's tools, never through a vendor's own API or file | One Worker, three connections ([Connection](connection.md)) |
| Every text it works from has its source here; what the assistant keeps is a copy | Below |
| How to act on an answer travels with the answer (`instructions`), not in a prompt | `day_brief`, `schedule_start`, `assistant_setup`; Home serves the operations prompts |
| A tool, a text or a page calls it 「助理」, never a product's name | `test/skill.test.ts` for the skill; review for the rest |
| Who calls is told by the server from the client's own name in the MCP envelope, never by an argument | `worker/src/assistants.ts` |
| One assistant is in charge at a time | `assistant_take_over`; the others' scheduled runs stop |
| What only one vendor can do is used only where the work is still done without it | An owed run is fired by its trigger where the scheduler can, and is done on the spot where it cannot |

An app gives the assistant a tool by naming one of its own API's methods in a table; there is no code to write
([an app's tools](../../tools/assistant/README.md)). A new hand-over, such as an app that needs data from a service only
the assistant can read, is such a tool and a step in a task's text. It needs nothing from the vendor beyond MCP and its
own connector to that service.

## What is held where

| What | Source | On a change |
| --- | --- | --- |
| Tasks, mail, notes, Watch, Recall, Work, plans | The apps, through the tools | Nothing to do |
| The skill | [`plugin/skills/personal-cloud/SKILL.md`](../plugin/skills/personal-cloud/SKILL.md) and each app's `assistant/guide.md`, joined by the build and served by `assistant_setup` (part `skill`) | Copied; `assistant_check` tells an old copy by its version line |
| What the owner decided and prefers | `agreements` ([records](assistant-records.md)) | Copied into its memory |
| Which tasks run, when, and their history | `scheduled_tasks`, `scheduled_runs` | Created again under the same key; the history goes on |
| What each task does | `task_texts` (`schedule_text_get`, `schedule_text_set`) | Handed to the run by `schedule_start` as `work` |
| The operations round's and briefs' instructions | The private policy, served by Home | Nothing to do |
| Which assistant is in charge | `assistant_terms` | `assistant_take_over` |
| Logins to other services (calendar, mail, accounts) | Each vendor's account | The owner connects them again |
| The assistant's own memory and chats | The vendor | Lost, but for what is in `agreements` and Work |

`task_texts` holds the owner's own words, which may name accounts: it is private data like the agreements, never in the
repository or a log. A text changes only when the owner asks in the conversation, every version is kept (the newest
20), and the next morning's brief names a changed one, so that a text that something else talked the assistant into is
seen and put back.

A text gets here when an assistant that already has the task is told to take over: it tells the owner, keeps its own
prompt with `schedule_text_set` and puts the fixed line in its place. Until then `work` is null, the prompt in the
vendor's scheduler says what to do, and `assistant_check` names the task under `texts_kept`.

## A scheduled task's prompt

The vendor's scheduler holds a time and one fixed line that names the task (`taskPrompt` in `worker/src/task-texts.ts`):
call `schedule_start`, stop on `go: false`, do `work`, call `schedule_finish`. So changing what a task does changes no
prompt. The three tasks the server recognises by a call of their own (the morning's brief, the operations round and the
operations brief) keep their whole text as the prompt, because two of them use another connection alone.

## What stops a double run

`mayRun` holds back a scheduled run only when the caller is certainly another assistant: a vendor the server knows, or
one that was in charge before. A client without a name, or with a name never heard of, goes on: a vendor that renames
its client must not stop the owner's tasks. The operations round matters most, because Home counts a second round in a
day as a fault and lowers the agent's mode; `ops_checkin` therefore refuses it before it reaches Home. The name is what
the client says of itself, so it only divides the work. Access alone decides who may connect.

Until the first `assistant_take_over` nobody is in charge and nobody is held back. Scheduled runs of the owner's Claude
project use none of these calls and are never held back.

## What each vendor limits

Read from the vendors' own pages on 2026-12-22; read them again before a change.

| | Claude | ChatGPT |
| --- | --- | --- |
| Own MCP server | Custom connector, by the owner in the settings | Custom MCP server as a private plugin, by the owner on the web. The help page names Business and Enterprise/Edu; this account's own plan did use it on 2026-12-20 |
| Skill | Uploaded, or saved from the card the assistant shows | Part of the plugin, or an instruction to read `assistant_setup` first |
| Skills served over MCP | Not in scheduled runs | Planned |
| Scheduled tasks | Cron, at least an hour apart | By plan: 3 (Free, Go), 5 (Plus), 10 (Business, Edu), 15 (Pro, Enterprise) active; at most hourly |
| Start a task at once | Yes, by trigger id | No |

- The registry holds eight tasks: a plan with fewer slots runs the first ones and names the rest, or merges the light
  checks into one.
- The MCP Skills extension (`io.modelcontextprotocol/skills`) would hand the skill over by itself. It is not used:
  neither vendor loads it in a scheduled run, and beside an uploaded copy the assistant would have two. Look again when
  both do.

References: [Claude connectors](https://claude.com/docs/connectors/building/authentication),
[ChatGPT custom MCP servers](https://help.openai.com/en/articles/12584461),
[ChatGPT scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt).

## What the first two changes showed

The assistant was changed on 2026-12-20 and back on 2026-12-21, by hand. Each took a day and several releases, because:

- product names stood in Home's pages, the prompts and the runbooks (now 「助理」);
- the skill was kept twice and the copies had drifted by some 200 lines (now one file with a version);
- the scheduled tasks' times and prompts were in the vendor's account alone (now the registry and `task_texts`);
- what had been agreed went into the last assistant's own notes (now `agreements`);
- both assistants' tasks could run on the same day until one was paused by hand (now one is in charge).

What stays by hand is signing in, the vendor's connectors to other services, and one sentence.
