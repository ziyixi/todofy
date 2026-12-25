# 记忆

`memory.ziyixi.science`: what the owner's assistants remember about the owner, whichever assistant that is this year.
People, preferences, habits, decisions and what is under way, each in one line, with every change kept. An assistant
reads and writes it with two tools and tidies it once a week with three more; the owner reads, corrects and takes back on
the page.

It is a database inside and a folder outside: an assistant first reads the whole list, one line for each memory under a
heading for each topic, and then opens or searches what it needs. Tasks, mail and notes stay in their own apps.

| Read | For |
| --- | --- |
| [docs/design.md](docs/design.md) | What it holds, reading, writing, search, storage, limits, signals |
| [docs/experiment.md](docs/experiment.md) | How the tools and their texts were chosen: ten ways to connect it, compared |
| [docs/backup.md](docs/backup.md) | Daily backup, second copy, drill and restore |
| [AGENTS.md](AGENTS.md) | Rules for a change here |
| [proto/memory/ui/v1](../proto/memory/ui/v1/memory_ui_service.proto) | The API |
| [assistant/](assistant/tools.toml) | The tools and the assistant's guide |
| [app.toml](app.toml) | Its place in the catalog: Home tile, Access, platform capabilities |

## Layout

| Path | Holds |
| --- | --- |
| `worker/src/` | The Worker: `index.ts` (login, page, the assistants' entrypoint, status), `state.ts` (the Durable Object), `api.ts` (one handler for each method), `memories.ts` (what a save does), `words.ts` (search and likeness), `links.ts` (what belongs together), `list.ts` (what a reader is handed), `dream.ts`, `dream-helpers.ts` and `dream-rollback.ts` (tidying and undoing it), `secret.ts` (what is refused), `store.ts` (the tables) |
| `web/src/` | The page: `Overview.tsx` (the drawings), `MemoryList.tsx`, `MemoryWindow.tsx` (one memory and its history), `MemoryForm.tsx`, `RelatedPicker.tsx`, `DreamHistory.tsx` (what was tidied) |
| `assistant/` | The tools ([tools/assistant](../tools/assistant/README.md)) and the guide |
| `worker/test/` | Node tests of the rules and the search exam, and `runtime/`: the built Worker and its object in workerd |
| `faults/` | The running Worker while Storage, Home, Access, R2 or the machine fails ([service kit](../docs/service-kit.md)) |
| `deploy/` | The deploy variables' guard and the bundle size check |

## Checks

`bazel test //memory:check`: type checks, lint, unit, workerd and fault tests, the page in a real browser at two widths,
and the bundle size. Every memory in them is invented.
