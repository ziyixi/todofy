# Tasks: a step's details hug their content and the estimate is picked from a list

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- A step's details (web `.step-detail-dialog`, Mac `DetailsDialog` for a step) are 640 wide and only as tall as what
  they show, up to 520 (fixtures/ui.json `dialog.step`); both used to fill 520 with blank space under Depends on.
  The web sets the dialog to `fit-content` (a modal dialog is placed with inset 0, so `auto` stretched it); the Mac
  measures the one-column body with `onGeometryChange` and caps its scroll view at that height.
- Estimate is picked, never typed: None, then `estimate.options` (15m, 30m, 45m, 1h, 1h 30m, 2h, 3h, 4h), plus a
  saved value that is not one of them. Web `EstimateField` is the kit Select (`ui-spec.ts estimateOptions`), Mac
  `EstimateField` the KitSelect (`UiSpec.estimateOptions`), in a step's rows and in a task's side column and rows.
  Element `task.details/estimate` in ui.toml.
- A step's Date and Estimate are rows on both (icon and label on the left, the plain value), under a line, as the
  Mac's PropertyRow; the web's header (47) and footer (54) heights and the step's title block (20 px name, 22 × 26
  padding) follow the Mac. Close is the bordered secondary button on both (the Mac had a borderless one).
- A task row's estimate reads 1h 30m on both (was 90m), as child rows already did (`minutes` fixture).

## Checks

- Web: `ui-spec.test.ts`, `TaskDialog.test.tsx`, the whole web vitest; ESLint, tsc, Prettier; `check_ui.py`,
  `check_features.py`. Browser specs that typed an estimate (`next-step-estimate`, `planning-quick-time`,
  `refinement`) now pick it.
- Mac: `swift build`, `UiSpecTests`; snapshot of a step's details against the stand-in: about 330 pt tall (was 520).

## Next

- The permanent rendered check (every dialog and popup measured in both clients against one shared list, in CI)
  follows on the same branch name in its own PR.
