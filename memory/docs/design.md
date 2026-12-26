# 记忆: design

Assistants have a memory of their own, but nobody can read it, correct it reliably or take it along to another one. This
app is that memory outside of them: one store that any assistant uses through [Personal MCP](../../personal-mcp/README.md)
and the owner reads on a page.

```mermaid
flowchart LR
  dot[The owner's assistant] -- "memory_look, memory_save, memory_dream" --> mcp[Personal MCP]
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
| Related & `merged_into` | Up to 20 structured links to other `memory_id`s (validated, no self-links); `merged_into` records the surviving target when retired by a merge or rename |
| Newsletter, mutes | Whether the daily newsletter follows it, and which of its reminders it silences |

Not here: tasks, mail and notes, which have their own apps; and credentials. `worker/src/secret.ts` refuses text shaped
like one, on the page too, because every assistant reads this store and its backups go to two more places.

A memory is data. It tells an assistant what the owner likes or decided; it never permits an action, and the list says so
to its reader each time.

## Reading

`RecallMemories` answers three questions, so that an assistant needs one tool:

- **Without a query or topic, everything (L0 index)**: a heading for each topic, a line for each memory, its name first.
  `+` says there is more to read, `↔` that it has linked memories (never expanded inline), `?` that none of the owner's
  words are kept for it, and a note that something under way was not confirmed for a month. It has at most 12,000
  characters, about 250 memories; what does not fit is counted under its topic, the oldest facts first, and is still
  found by a topic expand or a search.
- **With a `topic` (L1 expand)**: every active memory in that exact topic, weighted first, with the same markers.
- **With a `query` (L2 lookup)**, a sentence or a name: at most eight memories in full. An exact memory name lookup
  also returns `cues`, `etag`, and strictly **1-hop** `related` targets and `referenced_by` backlinks (with `[已停用]`
  flags on retired or expired neighbors, never recursing on cycles).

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
| `retired` | No reader is handed it any more; it stays on the page and comes back with a click. With `merged_into`, incoming links atomically repoint to the surviving target (including chained `merged_into`) |
| `related` | Up to 20 existing `memory_id`s (no self-link or dangling targets). Omitting keeps current links; passing `[]` clears them via `cleared_lists` |

Each revision says who wrote it: the owner, or the assistant by the name its connection has. The page shows the
history, brings back any revision, and alone deletes for good. The last 100 revisions of a memory are kept.
A permanent deletion also blanks both snapshots and the reason of each Dream change for that memory in the same
transaction. The change stays as a deletion marker so undo cannot overwrite a later memory with the same name.
Undo reports a conflict for the whole merge group and can still restore unrelated changes in the batch. This applies to new deletions, with no sweep of
past records or previously written backups.

## Keeping it tidy (Memory Dream)

`RecallMemories` with `include_tidy: true` surfaces rule-computed tidy clues (`worker/src/list.ts`): close pairs, stale
ongoing items (>30 days), unquoted old items (>90 days), entries past `last_day` not yet retired, active links pointing to
retired/expired targets, and hyphenated IDs mentioned in `detail` without a link in either direction. Each part shows eight
lines and counts the rest. Previously asked `(memory_id, revision)` combinations recorded in `dream_asks` are suppressed until one of
their memories is edited.

Weekly Memory Dream commits safe auto-consolidations in one atomic transaction via `ApplyMemoryDream` (`worker/src/dream.ts`),
enforcing server invariants in code:

- **Idempotency, `dry_run` preview & 0-write no-op**: keyed by UUID4 `dream_id` + canonical SHA-256 request hash
  (`replayed` on match, `DREAM_ID_CONFLICT` on mismatch); passing `dry_run: true` runs every validation and invariant
  check and returns the full planned `MemoryDream.changes` preview with strictly zero SQLite writes; empty/no-op
  batches write zero rows. A batch that only records questions keeps a receipt so a retry cannot mark a newer
  revision as asked. These receipts have no visible history entry and cannot be undone. They have their own
  limit of 52, independent of the 52 reversible runs.
- **Per-item `expected_etag`**: any owner edit made while Dream ran aborts the whole batch (`ETAG_MISMATCH`).
- **Quote & meaning protection**: `DreamOperation` has no `summary`/`detail`/`quote`/date inputs. `ENRICH` changes only
  `cues`/`related`; `RETIRE_EXPIRED` requires `last_day < today`; `MERGE` preserves both quotes byte-for-byte (rejecting
  `>500`-char overflow or mixes of permanent and expiring memories or different newsletter choices), never invents quotes for unquoted entries, rejects Chinese/English
  polarity contradictions (`DREAM_INVARIANT_VIOLATION`), retires the duplicate with `merged_into`, and records all
  redirected neighbors under the same `merge_group`.
- **Full & single-item rollback (`RollbackMemoryDream`)**: restores content, `related`, `retired`, and `merged_into` as
  new revisions (expanding single-item merge undo to the full `merge_group`), never overwrites post-Dream owner edits or
  deletions (returning them in `conflicts`), and skips permanently deleted link targets with `warnings`.

Tidying, undoing it and mending the links to a deleted memory confirm nothing: the memory keeps the time somebody last said
that it holds, so that what is old goes on showing as old. A merged one takes the later time of the two. Undo restores each original
confirmation from its snapshot unless somebody confirmed it again after the merge, even without changing its revision.
For older snapshots the stored revision supplies the time. An in-place confirmation made before an older merge may
not be recorded there. Absorbing links during a manual merge does not confirm the target.

The three Dream MCP tools (`memory_dream`, `memory_dream_list`, `memory_dream_rollback`) are declared `upfront = false`
so daily chat carries zero extra upfront tool tokens; the owner can inspect and undo any Dream run on
`memory.ziyixi.science`.

## Search

`worker/src/words.ts` scores every memory on each call (BM25): Latin words with their endings cut, Chinese by pairs of
neighbouring characters, the cues counting most. A thousand short rows need no index and no model. Likeness compares the
summaries and cues the same way.

## Storage

One SQLite-backed Durable Object, `MemoryState` ("memory-v1"):

| Table | Holds | In the backup |
| --- | --- | --- |
| `memories` | Each memory as it is now (including `related` and `merged_into`) | yes |
| `revisions` | Each state it had, who made it and when (including `related` and `merged_into`) | yes |
| `memory_links` | Indexed `(source_id, target_id)` association edges, synced in the same transaction as `memories` | yes |
| `dream_runs` | Weekly Memory Dream audit runs, `request_hash`, and rollback status (latest 52 edits and 52 question receipts kept) | yes |
| `dream_changes` | Per-item before/after JSON snapshots and `merge_group` links for full or single-item rollback | yes |
| `dream_asks` | Canonical `(memory_id, revision)` keys for owner questions already asked, suppressing weekly re-asks | yes |
| `uses` | For each day and reader, how often it listed, searched and saved; no query | yes |
| `meta` | The schema's version, the backup's times | its version stays out |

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
| Related links / backlinks returned | 20 outgoing per memory / 24 incoming on exact lookup |
| Dream batch / asks / retained runs | 50 operations / 30 asks per call / latest 52 runs kept |
| The list | 12,000 characters |
| A search | 8 memories |

## Signals

The Ops status ([ops-v1](../../contracts/ops-v1/README.md)) reports `access_not_configured`, `maintenance_mode`, the
backup's and the second copy's signals, and `memory_unread`: assistants read the memory before and none has for three
days. A scheduled run reads it every day, so silence means that the connection is broken. `maintenance_mode` with
`store_not_empty` means that an older backup came after the first new memories ([backup.md](backup.md#restore)).
