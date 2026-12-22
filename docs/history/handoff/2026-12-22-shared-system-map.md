# Shared system map with moving dots

Branch: claude/project-thread-5maa8v
Status: merged
Archived: 2026-12-22

**What changed.** Home's system map is `systemMap` in `packages/ui-charts` (`src/map.ts`, `src/map-dots.ts`), so another
page can draw a part of the system with it. Home keeps its icon chips (`lib/entry-chip.ts`), how busy a line is
(`linkBusy` in `lib/overview.ts`) and the row of apps under the map. Dots travel the lines at one speed, closer together
where more went along; a broken stop turns red with its lines, which are dashed and still. The component site shows it
with made-up data.

**Checked locally.** The charts' unit tests, types and lint; Home's and the component site's lint, unit tests and
browser check; both pages looked at with synthetic data at 1440 and 390.

**After release.** On 总览 the dots move, a hover lights the whole way through a stop, and a click opens its window. With
the system's "reduce motion" on, nothing moves.
