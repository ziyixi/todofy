# Rule UI-KIT, and the component library site behind Access

Branch: claude/project-thread-wdu6nt
Status: in progress
Updated: 2026-12-12

Follows the component kit and its site (`docs/history/handoff/2026-12-12-ui-kit.md`).

## Done

- Rule UI-KIT (`tools/web-controls/check_web_controls.py`, `//tools/web-controls:check`, in `//tools:check`):
  counts the browser's own select boxes, date/time inputs, check boxes, radio buttons and
  `window.confirm`/`alert`/`prompt` per file in every web interface's TypeScript and HTML (the kit, its site, the
  website, tests and tooling are exempt); `web_controls_baseline.json` froze 109 uses in 51 files, counts only fall.
  The same check holds every Mac name in `packages/ui-kit/components.toml` to a Swift declaration. Registered in
  `tools/rules/rules.toml`, cited in AGENTS.md, noted in the kit's README.
- Fleet on the kit: the node choice is `Select`, the time range `Segmented` (the hand-drawn select and radio CSS
  is gone); Vite dedupes React because the kit is linked with React as a peer (as the site does).
- Todofy on the kit: both model choices and the digest's top-N are `Select`;
  the kit's `Select` gained `firstFocus` (a dialog's first focus, through `data-autofocus`).
- Model Router on the kit: the request filters (time, app, model, state) and the playground's model and effort are
  `Select`/`TextField`, its two check boxes `Checkbox`.
- Kit: `@ziyixi/ui-kit/testing` `chooseOption` (tests pick an option the way the owner does); its check box, toggle
  and field rules now hold against an app's global `label`/`input` rules (a column label, a 37 px input).
- Kit dates: `DateField` (a field-like trigger and the kit's own month panel with 今天/清除, min/max), `Calendar`
  (the month inline), `TimeField` (24-hour hours and minutes in two boxes) and the helpers `dayOf`, `shiftDay`,
  `dayLabel`; pages 日期 and 时间 on the site. Apps' `<input type="date|datetime-local|time">` move onto them.

## Next

1. After Infra apply creates the site's Access application: record its id and AUD in `config/resources.toml`
   (`[access_app_ids]`, `[access_audiences]` "ui"), run the generators (`tools/cloud-config/generate.py`,
   `tools/service-catalog/catalog.py`, `tools/service-catalog/inventory.py --generate`), raise
   `ui/deploy/deploy-vars.mjs`'s guard to 'strict', and check the site through Access.
2. Move the apps onto the kit one by one; each lowers the ledger with `--write-baseline`.

## Evidence

- Local Bazel: `//tools/web-controls/...`, `//.github/scripts:audit_test`, `//.github/scripts:docs_test`,
  `//packages/ui-kit:check`, `//ui:check`, `//fleet/...`, `//todofy/web/...` and `//model-router/web/...` (with `ui_check`).
