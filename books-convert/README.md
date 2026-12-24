# books-convert

Turns a PDF of the [shelf](../books/README.md) into text a reader can lay out again: headings, paragraphs, lists, code,
tables, formulas, notes and pictures, without the page's size, columns, running heads and line breaks. It is a Python
program on the VPS that keeps nothing: the shelf holds every book, its queue and its files.

## How a book gets here

Every 30 seconds the program asks the shelf for the book that has waited longest
([`books.convert.v1`](../proto/books/convert/v1/books_convert_service.proto)), reads its file, converts it, sends the
files back and says that it is done. Nothing calls the program; its one port answers `/healthz`. While it works it
tells the shelf how far it is, which also keeps the book its own. When it dies or loses the shelf half way, the shelf
gives the book out again ten minutes later; when it fails over the book, it says so and the book waits again at once.
After three tries the book has failed. When it is told to stop, as with every release, the book keeps its place and
loses no try; only the sixth stop in a row over one book counts as one. A file that cannot be converted (locked, damaged,
without a word, too large) ends with a reason from the shelf's list, which the owner reads there.

A scanned book has no letters to read. Its pages go to the shelf as pictures, which has a model read them
([scanned books](../books/docs/design.md#scanned-books)), and come back as the blocks of a page. While nobody can read
them, the book goes back to wait.

The shelf knows the program by a token derived from the server's report key, which opens much more. The program reads files
of strangers, so it never has that key: a container of its own runs first and writes the tokens into files (`tokens.py`,
`[deployment.prepare]` in [app.toml](app.toml)).

Each attempt has a 150-second deadline shared by connection setup, token rotation, headers and all body reads.
The shorter inactivity limit is 60 seconds, or 120 for a page a model reads. A claim gets one attempt. Other calls
get up to five attempts, including at most 40 seconds of pauses between them. A program that gave no sign for four minutes hangs: `/healthz` fails and the cluster
starts it again. It first says where it hangs, in its log and as a step
`hangs.<module>.<function>` in the [traces](../traces/README.md).

The conversion runs in a process of its own with a limit on memory (`apart.py`): a file made to break the PDF library
ends that process, not the service. That process needs no network: it leaves the pictures of a scanned book in its folder,
and the service has them read. At startup the service removes only its own marked, unlocked conversion directories.
Unmarked folders from earlier releases stay with their temporary volume. For a text book the service logs `lost`, the rounded count of missing source words
per thousand measured words. It never logs the words, title, author or notes. This estimate omits running heads,
printed contents and short fragments, and does not score recognition on scanned pages.

| Path | What it does |
| --- | --- |
| `src/books_convert/__main__.py` | `serve`, `identity` and `probe` |
| `turn.py`, `shelf.py`, `tokens.py` | One book from the claim to the last file; the calls to the shelf; the tokens for them |
| `apart.py`, `write.py`, `files.py` | The process of its own, and the files it leaves |
| `contents.py` | The table of contents: the file's own outline, else the headings found |
| `book.py`, `survey.py`, `stitch.py` | What is true of the whole book: its text size, running heads, chapters, text that goes on over a page |
| `upright.py`, `page.py`, `columns.py`, `flow.py` | One page: columns and reading order, then headings, paragraphs, lists and notes |
| `scan.py` | A scanned book: its pages as pictures, and what a model read off them as blocks |
| `cut.py`, `place.py` | Where a figure or a formula ends on a scanned page, by its ink; which rows of the page each piece stands in |
| `tables.py`, `code.py`, `formulas.py`, `shapes.py` | What is not running text. A formula and a figure become a picture, with the formula's letters beside it for the search |
| `read.py`, `glyphs.py`, `letters.py`, `styles.py` | What the file says about its letters, put right |

The files a book becomes, and which elements they may hold, are in the
[shelf's design](../books/docs/design.md#converted-files); a new element is added here and in the shelf's `clean.ts`
together.

## Limits

In a book with a text, a page without one stays a picture of the page. In a scanned book six pages are read at a time, so
300 pages take some minutes, most of them the model's. On one core a book of 883 pages took about a minute,
and one of 3,251 pages and 7,282 files took seven and a half minutes. The conversion process is capped at
1.25 GiB (`apart.py`). The Pod also needs room for the service itself, as declared in `app.toml`.

A page whose own lines do not show its columns, as one of formulas or one with a wide title and captions, is read in the
columns that most lines of the book keep to, where prose stands beside them.

For text pages, conversion and rendering use the same orientation. A short sideways page stays a searchable
picture if the direction is uncertain. Dotted contents entries need ascending page numbers. Surrounding prose
stays in the book. Crops are scaled to fit the WebP dimensions.

Too large is a book of more than 5,000 pages, one that becomes more than 20,000 files or needs more memory than its
process has, and one that takes longer than 45 minutes, to which each page of a scanned book adds 30 seconds (`apart.py`,
`turn.py`).

## Working on it

A change that makes the books better raises `EDITION` in `shelf.py`: the shelf then has the books it holds converted again
by themselves, all but the scanned ones ([converted files](../books/docs/design.md#converted-files)).

```sh
bazel test //books-convert:check
```

`tests/` makes its own PDFs; `faults/` runs the service against a shelf that is slow, wrong or gone
([service kit](../docs/service-kit.md)); `container_test` runs `identity` and `probe` in the finished image, and `probe`
converts a page. [app.toml](app.toml) is the one place that says how it runs on the VPS, and its release goes the way of
[every service there](../docs/service-kit.md#releasing-to-the-vps).

PDFs are read with [PyMuPDF](https://pymupdf.readthedocs.io/), which is under the AGPL-3.0; this program's source is
public in this repository, as that licence asks of a service.
