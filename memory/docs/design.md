# 记忆: design

Assistants have a memory of their own, but nobody can read it, correct it reliably or take it along to another one. This
app is that memory outside of them: one store that any assistant uses through [Personal MCP](../../personal-mcp/README.md)
and the owner reads on a page.

```mermaid
flowchart LR
  dot[The owner's assistant] -- "memory_look, memory_save" --> mcp[Personal MCP]
  run[A scheduled run starts] --> mcp
  mcp -- "service binding" --> state[(MemoryState)]
  owner[The owner] -- "Cloudflare Access" --> page[Page and memory.ui.v1] --> state
  letter[Newsletter] -. "what it should follow" .-> mcp
```

## What it holds

One memory is one lasting thing about the owner, in one line that says the thing itself.

| Part | For |
| --- | --- |
| Name, summary, topic, kind (fact, preference, decision, under way) | The list |
| Detail | What the line leaves out |
| Cues | The occasions it matters on, in Chinese and English; searched, never listed |
| Quote | The owner's own words. An assistant that infers something, or takes it over from an older note, leaves them out, and the list says so |
| First and last day | From when it holds, and until when; after its last day no reader is handed it |
| Newsletter, mutes | Whether the daily newsletter follows it, and which of its reminders it silences |

Not here: tasks, mail and notes, which have their own apps; and credentials. `worker/src/secret.ts` refuses text shaped
like one, on the page too, because every assistant reads this store and its backups go to two more places.

A memory is data. It tells an assistant what the owner likes or decided; it never permits an action, and the list says so
to its reader each time.

## Reading

`RecallMemories` answers two questions, so that an assistant needs one tool:

- **Without a query, everything**: a heading for each topic, a line for each memory, its name first. `+` says there is
  more to read, `?` that none of the owner's words are kept for it, and a note that something under way was not confirmed for a month. It has at
  most 12,000 characters, about 250 memories; what does not fit is counted under its topic, the oldest facts first, and is
  still found by a search.
- **With a query**, a sentence or a name: at most eight memories in full.

**An assistant finds out that it should look** from three places, none of which rests on its own memory:

1. The notice at the top of Personal MCP's instructions, which every client gives its model with the connection.
2. The start of a scheduled run: `schedule_start` and its siblings hand the whole list over with the task.
3. Its Skill, or [the guide](../assistant/guide.md) where there is no Skill.

[The experiment](experiment.md) says what each of them does.

## Writing

`SaveMemory` names one memory and gives only what changes. The program decides the rest:

| Given | Happens |
| --- | --- |
| A new name | A new memory, unless one that holds is close to it: then nothing is saved and the answer shows that one. The assistant corrects it, or says `separate` |
| A known name | The next revision, with the fields that were given |
| Nothing different | No revision; the memory counts as confirmed now |
| Another summary | It was said today and in other words, so the old day and quote go unless new ones are given |
| `retired` | No reader is handed it any more; it stays on the page and comes back with a click |

Each revision says who wrote it: the owner, or the assistant by the name its connection has. The page shows the
history, brings back any revision, and alone deletes for good. The last 100 revisions of a memory are kept.

## Keeping it tidy

Once a week the start of the first scheduled run also carries what to tidy (`worker/src/list.ts`): pairs that are close to
each other, what is under way and unconfirmed for a month, and what is without the owner's words and unconfirmed for three. The program
finds them by rules; the assistant decides, and asks the owner only what nothing else can tell. It is also asked to
compare its own built-in memory with the list, so that what the owner told it elsewhere arrives here.

## Search

`worker/src/words.ts` scores every memory on each call (BM25): Latin words with their endings cut, Chinese by pairs of
neighbouring characters, the cues counting most. A thousand short rows need no index and no model. Likeness compares the
summaries and cues the same way.

## Storage

One SQLite-backed Durable Object, `MemoryState` ("memory-v1"):

| Table | Holds | In the backup |
| --- | --- | --- |
| `memories` | Each memory as it is now | yes |
| `revisions` | Each state it had, who made it and when | yes |
| `uses` | For each day and reader, how often it listed, searched and saved; no query | yes |
| `meta` | The schema's version, the week last tidied, the backup's times | its version stays out |

A new version of the schema is a list of statements added in `worker/src/store.ts`.

## Who may call

| | Address | Known by |
| --- | --- | --- |
| The owner's page | `memory.ziyixi.science` | Cloudflare Access, then the checks of every owner page |
| Personal MCP, for the owner's assistant | the entrypoint `MemoryUiApi`, over a service binding | The binding; the assistant's name comes in `x-assistant` |
| Home | the entrypoint `Ops` | The binding; it sees no memory and no count |

Programs and coding agents have no way in: the app does not declare the plugin
[`programs`](../../tools/programs/README.md), so the entry for them has no binding to it. The operations connections of
Personal MCP do not offer the tools either.

## Limits

`worker/src/limits.ts` holds them all; the ones a caller meets are in the proto too.

| | |
| --- | --- |
| Memories | 1,000, retired ones included |
| Topics | 24 |
| Summary, detail, quote | 200, 4,000 and 500 characters |
| Cues | 12 of 40 characters |
| The list | 12,000 characters |
| A search | 8 memories |

## Signals

The Ops status ([ops-v1](../../contracts/ops-v1/README.md)) reports `access_not_configured`, `maintenance_mode`, the
backup's and the second copy's signals, and `memory_unread`: assistants read the memory before and none has for three
days. A scheduled run reads it every day, so silence means that the connection is broken. `maintenance_mode` with
`store_not_empty` means that an older backup came after the first new memories ([backup.md](backup.md#restore)).
