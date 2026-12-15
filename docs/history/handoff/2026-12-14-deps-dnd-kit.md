# dnd-kit 0.5.3

Branch: claude/deps-dnd-kit-2026-12-14
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Weekly dependency run, dashboard 0.x minor: catalog `@dnd-kit/abstract`, `collision`, `dom` and `react` 0.3.2 →
  0.5.3 (the dashboard's target; their own `state` and `geometry` dependencies resolve to 0.5.4). Used by the shared
  planning UI package and the Tasks web app.
- Changelog 0.4 and 0.5 read. 0.4 removed `DragDropEvents` and the `feedback` option of `useDraggable` and
  `useSortable` (now a `Feedback` plugin); neither is used here. 0.5 adds a `disabled` object to sortables and fixes
  missed state updates; no listed breaking change.
- `bazel test //packages/planning-ui/... //tasks/web/...` locally, browser suites included: 120 of 120 pass.
