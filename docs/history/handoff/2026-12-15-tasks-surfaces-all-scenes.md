# Tasks: every dialog both clients open is measured, and what the measuring found is fixed

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- 14 more scenes in `tasks/parity/fixtures/surfaces.json` (20 in all): the details' More menu, the Labels and Goal
  lists, a list's Display menu, Delete N tasks?, a project's menu, its editor and Delete this project?, Goals' More
  menu, the key result editor, its focus, Delete progress note?, Mail categories and Delete email?. Every surface both
  clients open now has a scene; the todo list holds only the seven surfaces one client does not open yet.
- Web: `test/browser/surfaces.spec.ts` opens all of them over `surfaces-seed.ts` (the stand-in's project, labels,
  goals and mails); `surfaces.ts` names a field by the words before it in its `<label>`, counts a kit checkbox, reads
  a goal option by its `data-item`, measures a kit menu by its popup frame. Mac: a scene asks the view that opens a
  surface to open it (`SurfaceRequest`, `.opensSurface(id)`), as a click would; `PreviewSnapshots` pictures and
  reports each.
- One confirmation card everywhere: the web's `components/ConfirmCard.tsx` (the kit's confirm dialog, Cancel and a
  red action) for a task, tasks, a project/label/filter (was inside the editor), a progress note and mail; the Mac's
  `Overlays.confirm` with the same words.
- A dialog with its own form is the web's host Dialog on both: the Mac's `KitDialogFrame` (12 pt title, ✕, hairline,
  footer) presented over the window with `Overlays.present` for the project/label/filter editor, the objective and
  key result editor (milestones one field each, Objective and Kind side by side), the focus months, and Mail
  categories (was a popup under the gear).
- Fixed what the comparison found. Web: Goals' More menu had no frame (a class that does not exist); Mail categories'
  Save had no fill outside Plan (planning-ui's accent variables); the goal form's Archived read at 16 px. Mac: focus
  months showed M10 (no locale); the goal list is the web's flat list with each objective under its key result and
  No goal; Display is a menu (Show completed tasks checked, no icons); menu widths are the web's; buttons are 34 high,
  checkbox rows 22, text areas at the web's line height; the Mail delete action is Delete mail.
- The stand-in (`tasks/mac/scripts/preview.py`) answers each step with its parent's title, as the Worker does.

## To do

- Merge after `CI gate` and the Tasks Mac app workflow are green; the Mac's scene comparison runs only there.
