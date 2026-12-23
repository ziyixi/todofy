# 书架

The owner's PDFs as books: a shelf with folders, pages that turn instead of scroll, text laid out for the screen it is
on, marks and notes, and the same place on every device. The reader draws its own pages; a PDF is only where the text
comes from, and its original page is one press away. For a scanned book,
[Claude Haiku reads the pages](docs/design.md#scanned-books) and Claude Sonnet checks uncertain readings.
At 5,000 input and 2,000 output tokens per call, two readings would cost 0.3 US cents and a review another 3 cents.

| Read | For |
| --- | --- |
| [docs/design.md](docs/design.md) | The way of a book, storage, limits, the converter's API and the reader |
| [docs/backup.md](docs/backup.md) | Daily backup, second copy, drill and restore |
| [AGENTS.md](AGENTS.md) | Rules for a change here |
| [proto/books/ui/v1](../proto/books/ui/v1/books_ui_service.proto) | The owner API |
| [proto/books/convert/v1](../proto/books/convert/v1/books_convert_service.proto) | The converter's API |
| [app.toml](app.toml) | Its place in the catalog: Home tile, Access, platform capabilities |

## Layout

| Path | Holds |
| --- | --- |
| `worker/src/` | The Worker: `index.ts` (login, page, status), `machine.ts` (the converter's token), `files.ts` (files between requests and buckets), `state.ts` (the Durable Object), `api.ts`, `lists.ts` and `convert.ts` (the two APIs), `pages.ts`, `jpeg.ts` and `readings.ts` (a scanned page, its dimensions and how far the readings agree), `requests.ts` (what they check), `store.ts` (the tables), `chores.ts`, `backup.ts` |
| `worker/ai/` | The prompt that reads a scanned page ([AI kit](../packages/ai-kit/README.md)) |
| `worker/test/` | Node tests of the rules, and `runtime/`: the built Worker and its object in workerd |
| `faults/` | The running Worker while the converter, Storage, Home, Access, the Model Router, R2 or the machine fails ([service kit](../docs/service-kit.md)) |
| `web/src/` | The page: `app.ts`, `reading.ts` and `outbox.ts` (an open book's marks and places, and what waits on this device to be sent), `kept.ts` and `network.ts` (reading [without a network](docs/design.md#without-a-network)), `again.ts` (a file that did not come is asked for again), `search.ts`, `settings.ts`, `upload.ts`; `shelf/`, `reader/` and `charts/` have a file a part |
| `assistant/` | What the owner's assistant may read of it, and how to use it well ([tools/assistant](../tools/assistant/README.md)) |
| `deploy/` | The deploy variables' guard, the bundle size check, and `check.sh`: after each release the converter's API must refuse a call without its token |

## Checks

`bazel test //books:check`. The page alone: `bazel test //books/web:check`, which also opens every view of
`web/ui_check.json` (an invented shelf) in Chromium at 1440 and 390 px.
