# Tasks details polish (Mac and web)

Branch: claude/project-thread-3wo1jd
Status: in-progress
Updated: 2026-12-15
Area: tasks

## Done

Owner feedback on the Mac app, applied to the web wherever the same thing exists:

- Step details: a narrow one-column dialog (Mac 640×600, web `step-detail-dialog`) with title, description, Date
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

## Remaining

- CI green on the branch, merge, web release through CI.
- Mac release `tasks-mac-v…` from main; the installed app updates itself through Sparkle. Check the installed version
  with PlistBuddy afterwards.
