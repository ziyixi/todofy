# The component library's text boxes on the framework-free apps

Branch: claude/project-thread-wdu6nt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- `@ziyixi/ui-dom` `textField(control, { label?, hint?, icon?, suffix? })` puts an app's own input or textarea (its
  name, value and listeners stay the app's) in the kit's `.pc-field` box, and given a label or a hint in the kit's
  `.pc-form-row` with the hint describing the control; `markInvalid` marks the box for an error. components.toml
  lists it as the text box's DOM builder.
- Links (its form, now the kit's card, and the search box), Watch (settings fields, the address, the backup name, the
  filter), Recall (search, the site picker, the dwell box, the App key, the site list, the token boxes) and Mailsort
  (the two prompt boxes) use it; selects and date fields in a form stand under the kit's caption. The apps' own input,
  select and text area rules are gone; a text box in a row of buttons keeps its flex sizing on the kit's box.
- kit.css: on a touch screen a text box's text is 16 px, so a phone does not zoom into it (Recall had this for its
  search box only).
- Recall's touch-target check no longer holds its own input height: text boxes are the kit's (40 px on touch).

## Checks

- The touched packages' tests, lints and `ui_check` (Links, Watch, Recall, Mailsort), `//tools/css:check` and
  `//tools/web-controls/...` on the branch.
- Screenshots of Links' form and Recall's settings at 1440 and 390 dark from the built bundles.
- The full suite on the PR's `CI gate`.

## Next

`handoff/ui-kit-followup.md`: the docs site's Access application, then the plain apps' buttons on the kit's
`.pc-btn`.
