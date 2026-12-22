# A reading app for PDF books

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- New app `books` ([README](../../../books/README.md), [design](../../../books/docs/design.md)), approved by the owner on
  2026-12-22: a shelf with folders, a reader that lays a PDF's text out again and turns pages, marks and notes, one place
  for all devices, and a search in every book. One Worker with one SQLite Durable Object and two buckets.
- New service `books-convert` ([README](../../../books-convert/README.md)) on the VPS: it takes one book at a time from
  the shelf, converts it without a model and keeps nothing. A scan without text is refused for now.
- The daily backup into `books-backups`, which holds the PDFs too, its copy into `books-copies`, Storage's monthly drill
  and the object that restores itself ([backup](../../../books/docs/backup.md)). That last part was Traces' own; both now
  take it from `@ziyixi/backup-kit/store` ([README](../../../packages/backup-kit/README.md)).
- A new VPS service keeps its images in the platform's package under its own tags, because a new package on GitHub is
  private until the owner opens it (`tools/cloud-config/cloud_profile.py`, [service kit](../../service-kit.md)).
- A Python service can be put together with `python_service_image`, and its fault tests run in a data directory of their
  own. `ui_check.json` can name a page without the app bar (`"fullscreen": true`).
- Home, the app switcher and the ops policy know the app and its signal `conversion_stuck`.

## Evidence

- Unit tests, tests of the built Worker in workerd, fault tests of both services, and the built page in Chromium. The
  converter's image ran against a local shelf with the production limits (one core, 1.75 GiB, read-only root): a book of
  883 pages in 63 seconds, one of 3,251 pages in seven and a half minutes with 0.75 GiB.
- The converter was tried on eleven public books and manuals: two columns, tables, programs, formulas, Chinese set from
  top to bottom. Nothing of them is in this repository.

## Merge order

The private rule for `conversion_stuck` first, then this change with the pin.

## After release

What follows the first release is in [reading-app-first-release](../../../handoff/reading-app-first-release.md).
