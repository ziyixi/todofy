# One book by its name, and one rule for a web address

Branch: claude/project-thread-wpy1b0
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The first of a series: the app 「自动化」 (flows) will put a link on the shelf, wait until the book can be read and make a
task of it. It calls the shelf over a binding and needs two things the shelf did not offer.

## Done

- `BooksUiService.GetBook`: one book by its name, so that a caller can wait for its conversion without reading the shelf.
- `CreateBook` with a web address needs neither an ID nor a title: the Worker takes the file's address (an arXiv, GitHub
  or Dropbox page stands for its file), the ID and a first title from it (`books/worker/src/address.ts`). The page's own
  copy of these rules is gone; the same address stays the same book, whoever brings it.
- `ListPassages` of one book that is not searchable yet answers UNAVAILABLE instead of an empty list.

## Remaining

- Nothing here. The app itself comes in the next pull request.

## After merging

- Nothing to run: the page and the Worker go out in one release.
