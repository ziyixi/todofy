# piano: agent notes

The root [`AGENTS.md`](../AGENTS.md) applies here too. Design: [`docs/design.md`](docs/design.md). Rules of this app:

- **Practising never waits for the network.** Turning a page, looping a passage, writing on the score and counting time
  work on the device's own copy; the server hears of it afterwards. No call may become necessary for playing.
- **Everything a device sends may come twice, late, or after another device's change.** A new kind of change names what it
  makes with an ID of the page's own, or carries a number that only grows, and changes nothing the second time
  ([`docs/design.md`](docs/design.md) "How devices stay the same").
- **The notes are the owner's.** Titles, composers, passages, lines and practice times never go into a log line, an error,
  the Ops status, a test, a mock, a commit or this repository's documents. Tests use invented pieces. Home sees one count.
- **A line is never changed, only taken away.** A place on the score is a page and a point on it, not a bar number, so it
  stays true when a later release counts the bars differently.
- **The owner's files cannot be made again**, nor what was written on them. They live in the backup bucket and in the
  second copy. Nothing deletes one before the owner deleted the piece, 30 days passed, and no kept backup names it any
  more. Only an upload that never got whole goes without the owner, 30 days after its last part.
- **The Worker calls nobody but Storage and Home's app list**, and nothing calls it but the page, Home and the owner's
  programs (`PianoApi`).
- **The page's content security policy is the strict one with four additions** (`worker/src/index.ts`), each with its
  reason beside it. Scripts, styles, fonts and pdf.js come from the page's own files.
- **The API is `piano.ui.v1`**: change `proto/piano/` first and run its lint, API lint and breaking checks. Its comments
  are the specification of every bound; `worker/src/limits.ts` holds the same numbers.
- **Deployed by Deploy only**, through `deploy/deploy-vars.mjs`; no `--remote` commands and no paid product.
- Run `bazel test //piano:check`. A change of a table also changes [`docs/design.md`](docs/design.md) "Storage" and raises
  `SCHEMA_VERSION`.
