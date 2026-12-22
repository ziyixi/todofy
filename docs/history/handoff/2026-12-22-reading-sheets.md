# Reading sheets for the subscription's sessions

Branch: claude/project-thread-tcbkb4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `graph.review.v1` has three more calls. `ListReadingBatches` lists what waits to be read, `GetReadingSheet` hands out
  one sheet (the rules, the answer's schema and a few inputs) and `SubmitReadingAnswers` takes the answers. An answer
  names its reader, is checked against the schema, and the first one for a call counts. So a session that stops in the
  middle loses only the sheet it was reading, and any later session goes on.
- Personal MCP has a tool for each: `graph_reading_batches`, `graph_reading_sheet` and `graph_reading_submit`, on the main
  connection and on the one of the scheduled runs.
- They exist so that reading the archive once more costs no API money: sessions on the owner's subscription answer the
  same prompts, and the answers go through the same checks as a paid model's.

## Next

- The private application answers these calls once its own change is live; until then the tools report that the method is
  not there. Its record is in the private repository.

## Checks after the merge

- Personal MCP lists the three tools, and `graph_reading_batches` answers after the private change is live.
