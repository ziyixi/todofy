# Tasks: every dialog, popup and menu is listed, and the main ones are measured in both clients

Branch: claude/project-thread-3wxfzh
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: tasks

## Done

- `tasks/parity/fixtures/surfaces.json` lists every surface (dialog, popup, menu) both clients open: 33, each with
  `scene`, `todo` (the client that does not open it yet, with why) or `only` (with why). Every opening in the web
  (`tasks/web/src`, `packages/planning-ui/src`) and the Mac (`Sources/TasksApp`, not the kit or the preview scenes)
  carries `surface: <id>`; `check_surfaces.py` (`//tasks/parity:check`) fails on an unmarked opening, an unknown id
  or a surface one client never opens. Surfaces without a scene and client todos are in
  `surfaces_todo_baseline.json`, which only shrinks. A select is a control of its surface, not a surface.
- Six scenes are measured against the same synthetic task (the stand-in `preview.py`; the web test seeds the same):
  task details, step details, new task, the date panel, a task's menu and Delete task?. Size within 12 pt, title,
  every non-button control by kind and label, buttons by kind. Web: `test/browser/surfaces.ts` reads the page,
  `surfaces.spec.ts` compares. Mac: `Views/Kit/SurfaceAudit.swift` (kit controls and surface roots report
  themselves while the preview runs), `PreviewSnapshots` writes `<id>.surface.json`, `check_surfaces.py --reports`
  compares in the Tasks Mac app workflow.
- Fixed what the scenes found: confirm dialog 340 wide on the Mac (was 380); menu rows and date choices 30 tall on
  the web (were 33); "More dates…" on the web; the dependency "+ Add" muted on the Mac (was accent); the date panel's
  typed-date words and help line on the Mac, six calendar weeks always, no Today button; a step's details 345 tall
  on both; the web's bordered button in regular weight and its red button in Tasks' red, as the Mac's kit.

- Then the looks the scenes do not measure, the web as the reference: the Mac details' right column is the web's
  (full-width 15 pt triggers with their icon and the chevron at the far end, a project as # in its colour, Add date
  and Add deadline in the text colour, labels as quiet chips over Edit labels); steps and subtasks in the details are
  42 tall in 15 pt, the grip shows on hover, Delete is always there and asks under the row; a done task's check is a
  bare muted ✓; the goal field has its chevron; the date shortcuts carry no check; no rule above Steps. The web's
  details Delete asks with the same confirm card as a row's Delete (Delete step? for a step); the host dialog ignores
  a nested dialog's cancel, which React passes up the tree.
- The Tasks Mac app workflow's runner has a screen shorter than 900 pt: the snapshot run overrides the window class's
  `constrainFrameRect` so the window keeps 1440×900 (the dialogs were 621 tall there).

## To do

- Merge after `CI gate` and the Tasks Mac app workflow are green; the Mac's scene comparison runs only there.
- Picture more surfaces (the todo list), and close the client todos: task.move, selection.menu,
  confirm.delete-catalog and the Plan menus on the web; progress.editor, focus.entries and mail.summary on the Mac.
