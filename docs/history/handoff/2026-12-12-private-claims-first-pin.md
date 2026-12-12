# Pin a private application's claims-first reading

Branch: claude/project-thread-dp81qt
Status: merged
Archived: 2026-12-12

## Done

- `private` points at the private merge commit whose batch jobs read documents claims first: every claim a passage
  states, its structure in the text's own words, and a check of the typed links derived from it; the claims are
  kept in the private store. Its spend limit follows the private jobs' $40 Router cap (#566).
- Model Router: a private caller's output cap is 16,000 tokens (was 8,192): a dense passage's reading, thinking
  included, runs past 8,192 (2 of 28 measured passages for the second pass). Router tests and the design doc follow.

## Remaining

- Release with the application's next release run; the application reads its archive again as its spend allows.
