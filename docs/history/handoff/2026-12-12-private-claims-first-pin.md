# Pin a private application's claims-first reading

Branch: claude/project-thread-dp81qt
Status: merged
Archived: 2026-12-12

## Done

- `private` points at the private merge commit whose batch jobs read documents claims first: every claim a passage
  states, its structure in the text's own words, and a check of the typed links derived from it; the claims are
  kept in the private store. Its spend limit follows the private jobs' $40 Router cap (#566). No public file changes
  besides this pin.

## Remaining

- Release with the application's next release run; the application reads its archive again as its spend allows.
