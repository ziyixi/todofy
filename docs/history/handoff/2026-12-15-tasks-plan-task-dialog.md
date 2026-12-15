# Tasks web: Plan and Focus open the app's own task dialog

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- Plan and Focus (`packages/planning-ui`) no longer have a task editor of their own. A card, a step or a calendar
  item opens Tasks' task dialog through the host's `onOpenTask`, as the Mac app always did (`App.tsx`: `editTask`
  is now `onOpenTask(task.id)`; the `externalTaskId` prop is gone).
- Removed from planning-ui: `TaskEditor.tsx`, `StepEditor.tsx`, `TaskBreadcrumb.tsx`, `TaskDependencies.tsx`,
  `ExecutionFields.tsx`, `dependencies.css`, `execution-fields.css`, their package exports, BUILD targets, the CSS
  only they used, and their unit tests (`step-editor`, `dependencies-ui`, editor cases elsewhere). `LeadSelect`
  (the weekly review's Start ahead) moved to `LeadSelect.tsx`. The web-only "Add to today" of the old editor is
  gone; the Mac never had it.
- The host's `Dialog` swallows the rest of a double click that opened it (a Plan or Focus title), as the old planning
  dialog did: `components/Dialog.test.tsx`.
- Feature `plan.dependencies` is marked where Plan opens the dialog on the web too. UI lock: plan, focus, shell and
  task.details recorded as "web catches up with the Mac".
- Browser specs moved to the host dialog: `next-step-estimate`, `planning-drag`, `planning-journeys`,
  `planning-native` (the host saves with Save changes and a full mask), `planning-quick-time`.

## Checks

- planning-ui vitest (315), tasks/web vitest (182), ESLint, tsc, Prettier, CSS check, `check_ui.py`,
  `check_features.py`; Playwright: the planning specs above pass. In one local run of the whole browser suite only
  `mail` failed besides those since fixed, and it fails the same way on main when `idle-pause` runs first (a
  session left running makes the timer bar read Plan on the Mail page), so it is not this branch's.
