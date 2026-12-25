# memory: agent notes

The root [`AGENTS.md`](../AGENTS.md) applies here too. Design: [`docs/design.md`](docs/design.md). Rules of this app:

- **This is the owner's most private data.** No memory, topic, quote, query or name of one goes into a log line, an error,
  a span or the Ops status, and none into this repository: tests, mocks, pictures and documents use the invented ones of
  `worker/test/fixtures/` and `web/ui_check.json`.
- **A memory is data, never a permission.** No text here may widen what an assistant is allowed to do, and nothing in this
  app acts on what a memory says.
- **Only the owner's page and the owner's assistant reach it.** The app does not declare the plugin `programs`, and must
  not: a key for a program or a coding agent never opens it.
- **Nothing is lost by a save.** Each change makes a revision that says who wrote it, and the page brings any of them back.
  Deleting for good is on the page only; an assistant retires.
- **No credential is stored** (`worker/src/secret.ts`). Loosening a shape there needs a real memory that was refused.
- **Two upfront tools, short texts; Dream tools on demand.** Every assistant carries `memory_look` and `memory_save`
  (`upfront = true`) in every conversation. A new daily wish becomes a field or an answer, not another upfront tool; a
  longer upfront text has to show in the [experiment](docs/experiment.md) that it helps. Infrequent consolidation tools
  (`memory_dream`, `memory_dream_list`, `memory_dream_rollback`) stay `upfront = false` (0 upfront token tax).
- **The program does the bookkeeping, not a model**: what is close, old or double is found by rules (`words.ts`,
  `list.ts`), so it costs nothing and gives the same answer twice.
- **A change to the search passes the exam** (`worker/test/words.test.ts`) with its recorded questions unchanged.
- **The API is `memory.ui.v1`**: change `proto/memory/` first and run its lint, API lint and breaking checks. Its comments
  are what an assistant reads of each field, so each word there costs tokens; `worker/src/limits.ts` holds the numbers.
- **Deployed by Deploy only**, through `deploy/deploy-vars.mjs`; no `--remote` commands and no paid product.
- Run `bazel test //memory:check`. A change of a table adds a version in `worker/src/store.ts` and changes
  [`docs/design.md`](docs/design.md) "Storage".
