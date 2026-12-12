# Pin a private application's claims view

Branch: claude/project-thread-dp81qt
Status: merged
Archived: 2026-12-12

## Done

- `private` points at the private merge commit whose owner view shows the documents' claims: on a thing's page
  (statement, status, who says it and when, relations in the text's own words, attributes, quote and source) and
  above each quote in a link's evidence. Its query copy carries the claims behind each queryable link's quotes and
  each thing's newest claims, within a fixed row cap. Its status page limits follow the $40 private jobs cap.
- In the same commit the batch jobs treat a relation's end as a time, not a denial: a passage saying a relation
  ended weighs against it only when it is newer than every passage affirming it, and the conflict search no longer
  counts such an ending as a contradiction.

- The pin also carries the private repository's lint and format parity and a fix to its backup manifest check: the
  application's backup manifest may name up to 64 tables (was 32, which the claims tables passed, so the snapshot
  after the previous release was refused).

## Remaining

- Release with the application's next release run: its gateway and its batch jobs release together, since the
  query copy's columns change on both sides.
