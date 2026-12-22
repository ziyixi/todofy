# Tasks: find by any words, and put projects and sections in order

Branch: claude/project-thread-9f53q7
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

Last of four parts of a usability review of Tasks; the others are in `2026-12-21-tasks-capture-and-close.md` and
`2026-12-21-tasks-today-and-typed-time.md`. Web and Mac change together (rules TASKS-PARITY and TASKS-UI-PARITY), and the
look of Tasks stays as it is.

## Done

- Search takes words in any order, also from the project's name and the labels, and offers the completed matches when no
  open task matches (`tasks/worker/src/task-search.ts`, `ListTasksResponse.completed_match_count`).
- New projects, sections, labels and filters go last; projects drag in the sidebar and sections by their heading, with
  Undo (`tasks/worker/src/catalog.ts`, web `CatalogDrag.tsx` and `useCatalogOrder.ts`, Mac `CatalogActions.swift` and
  `Kit/Reorder.swift`). Migration `0013_catalog_order.sql` numbers the existing ones once in the order they showed.
- A list seen before shows its last rows while it is read again, from memory only and with no extra request
  (`useTaskView.ts`, Mac `AppModel.swift`).
- Sort order is remembered per list; rows leave out the project or "Today" their page already says; Completed tasks show
  when they were done; the date field names more of what it accepts; the filter editor shows examples and a count; Goals
  and Plan have different icons on the web; phone drag handles are whole.
- The Plan keyboard browser test failed now and then: dnd-kit ignores a key pressed before the last drag step is done. It
  now waits for the lifted card to reach its place, and for the drag's mark to go (`planning-journeys.spec.ts`).
- Shared cases: `tasks/parity/fixtures/list-rows.json`. Behaviour: `tasks/docs/design.md`.

## After release

- Migration 0013 ran with the release: the sidebar's order is the same as before.
- Web: drag a project and a section, Undo each; search two words in either order; reload a list sorted by name.
- Mac: the same in the next release. Its drags cannot be tested in CI.
