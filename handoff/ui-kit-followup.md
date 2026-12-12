# Component library: the plain apps' toast

Branch: none
Status: follow-up
Updated: 2026-12-12

## Remaining

1. The framework-free apps still draw their own toast (a dark bar at the foot of the page, `.toast`, with its own
   button): Watch, Recall and Mailsort through `@ziyixi/ui-dom`'s `toast()`, Links through its own copy. Move
   `toast()` onto the kit's `.pc-toast` in a `.pc-toast-region` with a `kitLink` action, give Links the shared one,
   and drop the apps' `.toast` rules and the plain `button` rules left only for it.

## Done

- The kit and its site (`docs/history/handoff/2026-12-12-ui-kit.md`), rule UI-KIT and Fleet, Todofy, Model Router,
  Home and Mail Hero on the kit (`docs/history/handoff/2026-12-12-ui-kit-rule.md`), planning-ui on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-planning.md`), Tasks web on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-tasks-web.md`), the plain-DOM builders with Links, Watch, Recall and
  Mailsort on them (`docs/history/handoff/2026-12-12-ui-kit-dom.md`), Storage's console on the kit with rule UI-KIT's
  ledger empty (`docs/history/handoff/2026-12-12-ui-kit-storage.md`), the plain apps' cards, numbers, meters,
  segmented controls and empty states on the kit (`docs/history/handoff/2026-12-12-ui-kit-display.md`), their text
  boxes and form rows on the kit (`docs/history/handoff/2026-12-12-ui-kit-fields.md`), their buttons on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-buttons.md`), the site's Access application recorded
  (`docs/history/handoff/2026-12-12-ui-kit-access.md`).
