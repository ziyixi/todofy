# Tasks details polish (Mac and web)

Branch: claude/project-thread-3wo1jd
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

Owner feedback on the Mac app, applied to the web wherever the same thing exists:

- Step details: a narrow one-column dialog (Mac 640×520, web `step-detail-dialog`) with title, description, Date
  (with time) and Estimate only. No Project, Deadline, Start ahead, Priority, Labels or Effort.
- The rendered task description opens its editor on double-click (Mac `onDoubleClick` in `Views/Kit/Overlay.swift`,
  web `TaskDescription`); a double-click on a link still follows the link.
- Days ahead use cool colours: tomorrow `tasks-violet`, later `tasks-purple`. Overdue red, today green unchanged.
- Priority choices show coloured flags (Mac `PriorityChips`, web selection bar, planning-ui mail categories).
- Quick execution clears the planning stage and greys it out; leaving Quick before saving brings back the saved stage.
  Shared rule `chooseExecution` / `PlanningDraft.choose` pinned by `tasks/parity/fixtures/execution.json`.
- Notices dismiss themselves: 10 s with Undo, 6 s without, held while the pointer or focus is on them.
- Mac Plan and Focus re-read after a write made elsewhere in the app (`PlanningModel.follow(planRevision)`), and
  `refreshAll` (app reactivation, at most once a minute) bumps the revision. No polling added.
- Plan's Next steps: the always-open add field is now Todoist's Add steps row (Escape, Cancel or an empty Return
  closes it). A step drags as a lifted copy of its whole card with a dashed origin, onto a day or onto a sibling to
  take its place (line shows where; Mac `KitDrag` + `kitDraggableRow` / `kitReorderDrop` in `Views/Kit/Reorder.swift`,
  `PlanningModel.reorderStep` = ReorderTasks positions). Each step has Complete and a bin (Mac deletes with Undo,
  web asks once more over the card). Features `plan.steps.reorder`, `plan.steps.delete`.
- Mac task details: Steps and Subtasks drag into another order among their own kind (UpdateTask `sort_order`,
  `TaskOrder.dropOrder`), as the web already did. Feature `task.children.reorder`.
- Every Mac drag (Plan steps, Quick, day and Review cards, Focus queue, menu bar, details children) lifts a copy at the
  row's full measured size. SwiftUI centres a drag preview on the source view's centre, so a smaller preview sat
  mirrored around the cursor (grab left, card shows right); a same-size copy keeps the grab point under the cursor.
  Only list rows (`TaskRows`) keep the default preview.
- Mac week calendar: each Step (and each done one) shows a small line with the outcome it serves, as the web's
  calendar already did (`PlanLogic.outcome(of:)` = outcomeForTask, `PlanningModel.dayMeta` = stepMeta), plus its
  time or estimate. A step dropped on a day's card goes above or below it (MoveFocusStep `before_task_id`), so a
  day's order can be changed by dragging, as on the web (feature `plan.day-queue`).
- A Standalone or Quick commitment has no Add steps row in Next steps (both clients) and is not offered as a parent
  in the Mac menu bar's Add step. Quick cards show their own clock time or estimate in small type (both clients).

## After merge

- The web app releases through main's CI; the Mac app through the `tasks-mac-v…` release from main, which the installed
  app takes by itself through Sparkle (check the installed version with PlistBuddy). Drags were compiled and
  snapshotted, not tried by hand.
