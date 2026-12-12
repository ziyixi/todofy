# Tasks web's own controls onto the component library

Branch: claude/project-thread-wdu6nt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- Every select box, check box, date and time input left in Tasks web is drawn by the kit: the view's sort and
  Completed toggle, the bulk bar's priority, label and move lists and the row selection boxes, the task details'
  effort, planning stage, context, start-ahead unit and time, the recurrence editor, the subtask and step composers,
  the label picker, the catalog editor, the notification settings, GTD's area and item type, and Goals' key result,
  objective, kind, focus months and check boxes. Tasks web's ledger entries are gone.
- The kit gained `Pills` (several on/off choices in a row, as the Mac app draws a weekly repeat's days; its site page
  多选圆钮) and Checkbox hands its change event along (a row's Shift-click selects a range).
- Goals' focus months are a Select of the year's months; the editor asks for both months or none.
- Unit tests use `pick`/`shown` from `tasks/web/test/react.ts`; browser tests use `tasks/web/test/browser/kit.ts`.

## Checks

- `//tasks/web:check` (unit, type, lint and browser tests), `//packages/ui-kit:check`, `//packages/planning-ui:check`,
  `//ui/web:all` and `//tools/web-controls/...` on the branch; the full suite on the PR's `CI gate`.

## Next

The rest is in `handoff/ui-kit-followup.md`: plain-DOM builders for Watch, Recall, Mailsort, Links and Storage.
