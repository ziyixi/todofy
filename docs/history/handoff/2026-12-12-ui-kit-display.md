# The component library's display parts on the framework-free apps

Branch: claude/project-thread-wdu6nt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- `@ziyixi/ui-dom`'s `card`, `kpi`, `meter`, `segmented` and `emptyState` write the kit's markup (`.pc-card`,
  `.pc-stat`, `.pc-progress` with `data-tone`, `.pc-seg`, `.pc-empty`). A card stacks its parts with one 12 px gap
  (`data-stack`, also the React `Card`'s new `stack` prop); one with neither a title nor a note has no head.
- Mailsort and Recall dropped their own card, number, meter, segmented and empty-state CSS. Mailsort's day numbers
  sit in a card of their own; its batch and P1–P4 setup cards are `card()`s.
- Watch's change and watch cards are the kit's card (their lines keep Watch's tight spacing), and its empty lists are
  the kit's empty state.
- kit.css: a card head wraps on a narrow screen; an empty state and a form row keep to one column no wider than their
  box, and a select's value is cut with … instead of widening the page (a 390 px Mailsort settings page scrolled
  sideways by 3 px with the card's wider padding).

## Checks

- The touched packages' tests, lints and `ui_check` (Mailsort, Recall, Watch, Links, the docs site),
  `//tools/css:check` and `//tools/web-controls/...` on the branch.
- Screenshots of Mailsort's overview and settings, Recall's settings and search, Watch's changes and watches at 1440
  and 390 dark from the built bundles with their `ui_check.json` answers.
- The full suite on the PR's `CI gate` (every other app on the kit draws the changed kit.css).

## Next

The rest is in `handoff/ui-kit-followup.md`: the docs site's Access application, then the plain apps' text boxes.
