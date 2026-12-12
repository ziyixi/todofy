# Plan, Focus and the task editor onto the component library

Branch: claude/project-thread-wdu6nt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- The kit speaks English as well as Chinese: `KitProvider language`, `KitLanguageScope` for an embedded package, and a
  select's name joins label and value with the language's own colon. Segmented takes `disabled`.
- planning-ui draws every choice with the kit: the step minutes, the timer duration, pause when away, the completed
  toggle, the weekly review's lines and lead windows, the mail categories' labels and priorities, the task editor's
  stage, area, estimate, lead window and deadline, and the execution mode and routine switch. Its ledger entries are
  gone.
- Tasks web loads `kit.css` and wraps the app in `<KitProvider language="en">`, ready for its own controls.

## Checks

- `//packages/ui-kit:check`, `//packages/planning-ui:check`, `//tasks/web:check` and `//tools/web-controls/...` on
  the branch; the full suite on the PR's `CI gate`.

## Next

The rest is in `handoff/ui-kit-followup.md`: Tasks web's own controls, then the plain-DOM apps.
