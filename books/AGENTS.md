# books: agent notes

The root [`AGENTS.md`](../AGENTS.md) applies here too. Design: [`docs/design.md`](docs/design.md). Rules of this app:

- **The reader is the owner's.** Pages turn, nothing scrolls; warm paper; the text is laid out by the page itself, and
  charts are drawn with D3. The owner chose this look on a trial: keep it when changing something else.
- **The books are private.** Titles, authors, words, marks and notes never go into a log line, an error, the Ops status,
  a test, a mock, a commit or this repository's documents. Tests use invented books. Home sees counts.
- **Reading never waits for the network.** A page turn, a mark or a note is kept on the device first (`web/src/outbox.ts`)
  and sent later; only the server's yes, or a refusal that will not change, takes it off the device. Another device's newer place is offered, never jumped to. A book once opened stays on the device
  (`web/src/kept.ts`), so a file a page of text needs must be among those that are kept.
- **A converted file is a stranger's text.** `web/src/clean.ts` lets through only the elements, classes and addresses the
  converter writes. A new one is added there and in the converter in the same change; HTML is never assigned as a string.
- **Files are immutable under their address.** A new conversion writes a new revision; the old one stays a day for the
  devices that have it open.
- **The owner's file is the only thing that cannot be made again**, with the marks, notes and places. It lives in the
  backup bucket and in the second copy. Nothing deletes one before the owner deleted the book, 30 days passed, and no
  kept backup names it any more.
- **Only a scanned page goes to a model**, through the Model Router and on a lease of its book; a book with a text of its
  own never does. A reading is paid for once: keep it before answering, and count what it cost also when it is of no use.
- **The Worker calls nobody but Storage, the Model Router, Home's app list and the web address of a book's file.** An address and every
  redirect of it pass one rule (`@ziyixi/worker-kit/public-url`): a public host, never one of the owner's own. No address
  is ever in a log. The converter asks for work with its own token; the Worker holds only the token's SHA-256.
- **The assistant reads and never writes** (`assistant/`): its binding lets `GET` through only. A tool there is one method
  of the API whose answer comes in pages; a new one also says in `assistant/guide.md` when to use it.
- **The APIs are `books.ui.v1` and `books.convert.v1`**: change `proto/books/` first and run its lint, API lint and breaking
  checks.
- **Deployed by Deploy only**, through `deploy/deploy-vars.mjs`; no `--remote` commands and no paid product.
- Run `bazel test //books:check`. A change of a table also changes [`docs/design.md`](docs/design.md) "Storage" and raises
  `SCHEMA_VERSION`.
