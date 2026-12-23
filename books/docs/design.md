# Design

One Worker (`books.<zone>`) in front of one SQLite Durable Object (`BooksState`, "books-v1") and two private R2 buckets,
and a converter on the VPS that asks it for work. The Worker checks every caller and moves files; the object decides.

## The way of a book

1. The page cuts a PDF into parts of 16 MiB and uploads each with its SHA-256 (`PUT /upload/{book}/{part}`). A book's ID
   comes from the file's size and its two ends, so the same file added again is the same book, and an upload that broke
   goes on with the missing parts; the shelf says so once no part came for five minutes. A file on the web needs no
   device: whoever has its address gives it (`Book.source_uri`), and the object's Alarm reads the file into the same parts
   (`worker/src/fetch.ts`). The address names the book, and the page about a file on arXiv, GitHub or Dropbox stands for
   the file (`worker/src/address.ts`). A site that does not answer is asked three times in all, a minute apart.
2. `FinishUpload` puts it in the queue (`jobs`). The converter claims the book that has waited longest, reads its parts,
   and writes the converted files under a new revision (`files.ts`). Its lease ends ten minutes after its last call; the
   book then goes to the next claim, and after three claims without a result it is shown as failed.
3. `FinishBook` takes the revision only when `book.json`, `find.json`, `cover.webp` and as many files as were announced
   are there. From then on the shelf opens the new revision; the one before stays a day for a device that has it open.
4. The object reads `find.json` into the table the search over all books uses. `ListPassages` answers UNAVAILABLE for the
   seconds until then. Another app that waits for a book reads it with `GetBook` until it is ready or failed.

A failed book says why in the owner's words: not a PDF, locked with a password, pictures without words, too large, no file
at its web address, no more pages to be read this month, or the converter gave up. The file stays, and can be converted
again; one that never came can be asked for again.

## Scanned books

A file whose pages hold fewer than 20 letters to be seen is a scan (the median of a sample; letters a scanner hid behind
its picture do not count, for they are often wrong). Its pages are read by a model that takes pictures, one at a time:

1. The converter draws a page in grey, as large as the model looks at (2,500 squares of 32 px), and sends it to the Worker
   (`ReadPage`, `worker/src/pages.ts`). The Worker asks through the Model Router; the prompt is
   [`worker/ai/read-page.prompt`](../worker/ai/read-page.prompt). Six pages are read at a time.
2. The model answers with the page's blocks: headings, text, list items, code, tables, formulas, pictures, captions,
   notes and running heads, with a box for each table, formula and picture. The converter makes of them what it makes of
   any page: chapters, paragraphs that go on over a page, notes, and figures cut out of the page. The model's boxes are
   off by up to a line, so the ink of the page says where a figure or a formula ends (`cut.py`). One box in twenty is
   that of the piece before, so the page's rows are also dealt out to all pieces in their order, by how much ink so many
   letters take (`place.py`); a piece the model saw in the rows of another one is cut where its own are, and so is a
   formula whose box holds much more or less ink than it has letters, such as half a fraction. Lines that touch are two
   rows, and so are formulas side by side. A formula with no place of its own is set as its words.
3. A model that cannot make a page out does not say so: it writes something that sounds right, and something else the
   next time, or one line for ever. So a page of 60 letters or more is read twice (`worker/src/readings.ts`), and where
   the two differ in more than about one letter in thirty, or an answer is of no use, gpt-6.1-terra reads it, at ten
   times the price.
4. A reading is kept (`books-files`, `{book}/read/`) under the picture, the models and the prompt that made it. A
   conversion that broke off, or one made again, pays only for pages it has not read. While the better model is away, what
   the usual one said waits beside it (`.draft`), so that sending the page again asks only the better one. A new prompt or
   model reads anew.

Nobody checks the words against the page, so the page stays one press away as in every book. Nothing the model says is
trusted: four tags get through, all else is text. A page it cannot read after two tries (the prompt's `ai.attempts`, which
the converter learns with its lease) is shown as its picture; a book
without a word in it ends as pictures only.

| When | The book |
| --- | --- |
| The Router, the model or the binding is away | Goes back to the queue for ten minutes and loses no try; `conversion_stuck` reports it after two hours |
| The month's budget for `books` is spent (`model-router/settings/budget.json`) | Fails and says so; converted again next month, it goes on where it stopped |

Two readings of a page cost about 0.12 cent, the better model's about 1 cent (measured on December 22, 2026). A book of 300
pages in clear print comes to about 0.4 US dollars; one in small vertical print of a century ago, where most pages need
the better model, to about 3. The settings page says what was spent, from the table `readings`; the Model Router stops at
the month's budget. A book with a text of its own asks no model.

| Compared with the page | gpt-6-luna alone | Its two readings differ by |
| --- | --- | --- |
| English of 1910, 1,000 words of true text | no mistake | 0 to 6 in 100 runs of three letters |
| Modern Chinese, a gazette of 1980, one page of 600 characters | no mistake | 0 to 5 |
| Vertical Chinese of 1918, a novel it knows, 2,391 characters of true text | about 2 in 100 letters | 3 to 24 |
| The same print in small type, a report it does not know, 169 characters | 15 to 18 in 100, whole phrases made up | 39; gpt-6.1-terra: 2 in 100 |

A higher effort, wider pictures and parts of a page did not help the cheap model with small old print. The models know
famous books by heart: one once wrote on past the end of a page. The prompt forbids that, and the converter takes off a
page's end that the next page opens with.

## Storage

| Table | Holds | Backup |
| --- | --- | --- |
| `books` | A row a book: title, author, language, state, revision, sizes, times | yes |
| `parts` | The parts of its own file, with their SHA-256 | yes |
| `sources` | The web address a book's file comes from, and when it is asked next | yes |
| `places` | The last place of each of the eight devices used last | yes |
| `stretches` | Which letters of the book were read, as merged ranges | yes |
| `marks` | Marks and notes, with the words they stand on | yes |
| `reading_days` | Seconds and letters a day and book; stays when a book is deleted | yes |
| `readings` | How many pages of a scanned book a model read, and what that cost | yes |
| `requests` | What a device said of its reading, by request ID, for 30 days: said again, it counts nothing | yes |
| `leftovers` | Files to delete and when | yes |
| `meta` | The shelf's order and its version | yes |
| `jobs` | What the converter works on | no: queued again |
| `passages` | Every paragraph, for the search | no: read again from the converted files |

| Bucket | Holds |
| --- | --- |
| `books-backups` | `evidence/originals/{book}/{part}`: the owner's files; `backups/`: the daily backup |
| `books-files` | `{book}/{revision}/…`: the converted books; `{book}/read/…`: what a model read off scanned pages. Both can be made again, the second for money |

A browser keeps a file of `/files/{book}/{revision}/` for a year, so no revision is used twice, also not by the same file
added again after it was purged: the first one follows from the day the book is added.

Places in a book are a paragraph's ID and a letter offset, not a page number: pages depend on the screen. A mark also
keeps its words, which find it again after another conversion.

## Shelf

An order of books and folders, kept as the page last sent it; a folder holds books only, and one left empty goes. What is
read is always whole: a new book the order does not name stands first, and a deleted one keeps its place for when it comes
back. Until it is purged it also takes what a device read and marked before it heard of that.

## Converted files

`book.json` (title, language, chapters, contents), a JSON file a chapter with one HTML string a block, `find.json` (the
words of every block), `cover.webp`, `f/*.webp` (figures and formulas) and `p/*.webp` (the original pages). The page treats
them as a stranger's: `web/src/clean.ts` parses them in a document that runs nothing and lets through only what is on its
lists, and the content security policy allows no script or style but the page's own.

R2 fails now and then for some seconds. The Worker reads a file a second time, and the page asks again for one that did
not come (`web/src/again.ts`): a browser shows a picture that failed once as a broken one until the page is loaded anew.

## The two APIs

- `books.ui.v1`, for the owner behind Access: the shelf, books, reading, marks and the search. The shelf's order has one
  version; a change made on an older one is refused, and the page shows the newer order.
- The same API and the files over a binding: the entrypoint `BooksApi`, which has no address. The entry programs call
  ([`programs/BUILD.bazel`](../programs/BUILD.bazel)) may do with it what the page can; the binding of the owner's
  assistant lets nothing but `GET` through. [`assistant/tools.toml`](../assistant/tools.toml) names the methods that are its
  tools: the books, a book's headings, its text from letter to letter or by the words it holds, the marks with their
  notes, and the days that were read. Each answer is a page (`worker/src/lists.ts`): at most 24,000 letters of text, so
  that a book is read as far as a question needs.
- `books.convert.v1` under `/api/convert/v1`, for the converter. Access lets this one path through; every request carries
  a token derived from the Fleet report key (`deploy/deploy-vars.mjs`), of which the Worker holds the SHA-256. The
  converter never sees that key: a container that runs before it writes it the token (`books-convert/app.toml`). Asking a
  model takes the lease of a book as well, so that this token alone spends nothing.

## Chores

The object's one Alarm takes a step at a time: a restore first, then the chores, then the backup and its copy. The chores
fetch the files that come from a web address, read a new revision into the search, take a deleted book away for good after 30 days, and delete files nothing names any
more: converted ones at once, the owner's own file 35 days later, when no kept backup names it.

A new object does not know whether it lost its data. Until it has looked for a backup in its bucket and, through Storage,
in Dropbox, every call answers `RESTORE_RUNNING`. A Storage that says nothing for an hour does not keep the shelf closed: it
opens empty, and a copy that is found later is still restored while it is ([backup.md](backup.md#restore)).

## Limits

`worker/src/limits.ts` has them all. The ones an owner may meet: 512 MB a file, 1000 books, 2000 marks a book, 500 matches
counted a book, 100 characters a search. A file from a web address has 12 minutes to come, for the platform ends an Alarm
after 15.

## The page

Plain TypeScript with the shared kit and D3. A chapter is one long column box cut into pages by CSS columns; turning a page
moves the box. The device keeps its type settings; paper, marks and places come from the service. What is read is sent five
seconds after the last page turn, or as the page is put away, and a mark at once. What could not be sent waits in the
browser's storage (`web/src/outbox.ts`), which all windows of the page share. It leaves there only when the server took it,
or refused it in a way that will not change; a login that ran out, a lost network or an error of the service change
nothing. What was read adds to the day, so it carries a request ID and counts once however often it is sent.

## Without a network

The page is an app a phone can put on its home screen (`web/public/`). Three things stay on the device:

| What | Where | Until |
| --- | --- | --- |
| The page | A cache of the service worker ([`packages/offline-shell`](../../packages/offline-shell)) | The next version, which takes over while nobody looks at the page |
| The shelf and the reading days | The last answer of each call (`web/src/network.ts`) | The next answer |
| A book's text, figures and cover | A cache a book (`web/src/kept.ts`), from which the worker answers `/files/` | The book leaves the shelf, a newer revision is here, or 1 GB is full and it was opened longest ago |

A book is kept when it is opened, or from its menu; the pictures of its original pages are not, being most of its bytes (a
book of 417 pages takes 11 MB without them). A kept book opens from the device also with a network. While the service does
not answer, the shelf says so, shows what it knew last, and opens only kept books; what is read and marked waits as it
always does. A network that takes the call and gives nothing counts as none after three seconds; the answer is shown when
it comes after all. Everything else (adding, moving, the search over all books) needs the service.

When only the login has run out, the page goes to renew it at an address the worker leaves to the network, at most once a
minute by itself; an open book is not interrupted. Whoever can unlock the device can read the books kept on it without
that login; taking a book off the shelf takes it off each device the next time the shelf is read there.

A page may be older than the Worker that answers it, by the time one device was not used: the APIs stay compatible.

## Signals

| Code | Means |
| --- | --- |
| `access_not_configured` | No Access application yet: nobody can open the shelf |
| `maintenance_mode` | A restore is unfinished; with `store_not_empty`: an older backup came after the first new rows ([backup.md](backup.md#restore)) |
| `conversion_stuck` | Books wait and the converter has not shown itself for two hours, or nobody could read a scanned book's pages for so long. Waiting behind a book that is being converted is none |
| `backup_*`, `second_copy_*` | The daily backup or its copy is late, failed or missing |
