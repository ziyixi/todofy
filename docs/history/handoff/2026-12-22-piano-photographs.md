# Piano: photographs of an open book

Branch: claude/project-thread-6uhdip
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- What is no part of the page is taken out before staves are looked for: the table, the shadow in the fold, a strip of
  the page beside it (`piano/web/src/sheet/dark.ts`, `spread.ts`).
- A page in uneven light is evened first, and read both ways (`even.ts`). Two pages of an open book are parted where the
  first look at the picture parted them.
- Staves whose lines bend at their end are followed to where they end, and a barline that is hidden there does not end
  the system early (`staves.ts`, `systems.ts`).
- `READING` is 3: every device reads its pages again once.

## Evidence

- 72 simulated photographs of open books and pages on a table, with 488 systems: 431 are read without a fault, 318 in
  the release before. Ink that shows with the wrong system or not at all: 0.2 % of all, 6 % before.
- 120 simulated photographs of single pages, with 584 systems: 539 without a fault, 516 before.
- 1158 pages of scans and of programs' files: the evening of the light leaves the reading of 1149 as it was. Of the
  others three show other systems, all of them nearer to the print, and six differ by a point or two.

## After release

No real photograph was tried, and no iPad ([follow-up](../../../handoff/piano-first-release.md)).
