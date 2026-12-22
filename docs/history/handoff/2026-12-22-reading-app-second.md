# The reading app without a network, and with scanned books

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- A book once opened can be read [without a network](../../../books/docs/design.md#without-a-network), with the page
  on a phone's home screen. What is read and marked meanwhile is sent later. The worker behind it is shared
  (`packages/offline-shell`); two options were added for it: files the page keeps by itself, and addresses left to the
  network.
- The assistant can read the shelf: books, headings, text by place or by words, marks and days read
  ([tools](../../../books/assistant/tools.toml)). It cannot write.
- A book can be added by its web address. The object fetches the file itself; an address and every redirect pass the
  public-host rule of `@ziyixi/worker-kit/public-url`.
- The Model Router takes pictures for OpenAI's models, at most four in a request, and keeps none
  ([design](../../../model-router/docs/design.md)). The shelf is a caller of its own with USD 5 a month.
- [Scanned books](../../../books/docs/design.md#scanned-books): the converter sends each page as a picture, a model reads
  it, and the book is made of what it read. A page that was read is never paid for twice.
- `SCHEMA_VERSION` 2: the tables `sources` and `readings`, and an index over the marks.

## Evidence

- Unit tests, the built Worker in workerd, fault tests of both services and of the declared prompt, and the built page in
  Chromium at two widths. An invented book of eight pages, printed to pictures, comes back with its headings, lists,
  table, notes and figure.
- The cost is an estimate from the model's published prices: about 0.1 cent a page. How well the model reads a real scan
  was not measured before the release: this repository's checks reach no model.

## Merge order

Model Router first (it refuses a picture before its release, and the shelf then keeps a scanned book waiting), then the
shelf, then the converter. Deploy keeps that order by itself.

## After release

[reading-app-first-release](../../../handoff/reading-app-first-release.md) holds what is left.
