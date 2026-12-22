# Scanned pages read by Claude

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The owner decided on 2026-12-22 (21:17Z) that every API call goes back to Claude. The bookshelf reads a scanned page
  twice with `claude-haiku-5-5` and, where the two differ, once with `claude-sonnet-5-5` (before: OpenAI's Luna and
  Terra). The Router takes pictures for both since `2026-12-22-claude-pictures.md`; its OpenAI routes stay.
- Claude looks at a picture in 4,784 squares of 28 pixels, so the converter draws a page half as large again. It gives
  places well in pixels and badly in shares of the picture, so the prompt says how large the picture is and the Worker
  turns pixels into the thousandths the converter takes; the interface between the two is unchanged.
- Readings are kept under the models, the effort and the prompt: a scanned book converted again after this is read
  anew, and paid for again. The books on the shelf stay as they are.

## After release

- Convert the test pages (English print of 1910, vertical print of 1918, a gazette of 1980) and compare them with their
  true text; write the figures and the price of a page into `books/docs/design.md`.
