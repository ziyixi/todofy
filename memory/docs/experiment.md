# How the tools were chosen

A store is easy; the hard part is that an assistant looks into it without being told, and finds the right line. So ten
ways to connect one were compared before any of this was built. The owner "Lin", the 60 memories and all questions are
invented.

## What was asked

28 messages a person might send, each to a fresh assistant that also had eleven other tools (mail, tasks, plan, notes):

- 18 whose good answer depends on a memory without saying so ("three cuisines for Friday's dinner", where the owner has an
  allergy);
- 4 that need none, to see whether it looks needlessly;
- 6 with something to save: two corrections, two new things, and two that must not be saved (small talk, a password).

A small and a middle-sized model answered each, once with the tools offered whole and once with only their names offered,
as clients with many tools do (`later` below).

## Results

How many of the 18 looked, small model / middle model:

| Way | Tools at once | Tools later |
| --- | --- | --- |
| No memory | 0 / 0 | 0 / 0 |
| A folder of files: list, read, search, write | 12 / 15 | 7 / 14 |
| Search and save | 15 / 15 | 6 / 13 |
| List, search, read, save, retire | 17 / 17 | 7 / 15 |
| The same, and a notice in the server's instructions | 17 / 18 | 17 / 18 |
| The whole list in the instructions | not needed: all 18 used it | the same |
| The five tools, and matching memories added to other tools' answers | 17 / 17 | 7 / 15 |
| The five tools, and one line in the client's own custom instructions | 17 / 17 | 18 / 18 |
| Two tools: read (list or search) and save | 16 / – | 7 / – |
| **Two tools and a shorter notice** | **17 / –** | **17 / –** |

- **The notice decides, not the shape.** Without it, a client that shows only names left the small model looking 6 or 7
  times of 18, whatever the tools were; with it 17. It says when to look, not what the tools do. A line of the owner's own
  in the client's custom instructions does the same, and helps where a client drops the server's.
- **Two tools do as well as five**, at the same length, and leave an assistant less to choose from.
- **The whole list in the instructions** is never missed, but costs its length in every conversation, a client may cut it,
  and it is as old as the connection. It is handed over where that is no cost: at the start of a scheduled run.
- Nobody looked when nothing was needed, and the password was never saved.
- All six messages with something to save went right with the notice. The correction sometimes became a second memory: hence
  the likeness check, which answers with the existing one and saves nothing.

## What it costs an assistant

Counted with `o200k_base` on the text that is served, on the day of the first release:

| | Tokens | Read |
| --- | --- | --- |
| The two tools: descriptions 150, input schemas 378 | 528 | In every conversation, or once found where a client loads tools on demand |
| The notice in the server's instructions | 73 | In every conversation |
| `memory/assistant/guide.md`, a part of the skill | 284 | When the skill is opened |

The skill's section on scheduled tasks lost 219 tokens in the same change, so the skill as a whole grew by 65.

## The search exam

The 153 queries that the assistants wrote in these runs, with the memories each was after, are kept in
`worker/test/fixtures/search-exam.json`. `worker/test/words.test.ts` demands that at least nine in ten find one of them.
Counting words and pairs of Chinese characters (BM25) passes; what it misses, such as "vacation" for a memory that says
only 休假, is what the bilingual `cues` of a memory are for. A search by meaning would need a model call for each question
and an index beside the store. The whole list is at most 12,000 characters, so an assistant that found nothing reads it.

The two limits of likeness (`SIMILAR` in `worker/src/limits.ts`, and two words in common) were set on the same memories:
each said again in other words is recognised, and no two different ones of them are held back.
