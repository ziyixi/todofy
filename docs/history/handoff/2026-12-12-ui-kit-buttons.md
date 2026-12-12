# The component library's buttons on the framework-free apps

Branch: claude/project-thread-wdu6nt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- `@ziyixi/ui-dom` draws the kit's three buttons: `kitButton(label, onClick, { kind?, size?, ...attributes })` the
  kit's `.pc-btn` (secondary, primary, tint, quiet, danger, danger-quiet; `size: 's'`), `kitIconButton(icon, name,
  onClick, { size? })` its square `.pc-icon-btn` named for a screen reader, and `kitLink(label, onClick)` its text
  button `.pc-link`. components.toml lists them as the three buttons' DOM builders. The kit's icons gain `chevronUp`
  and `more` (three dots).
- Links (新建, the rows' 复制/编辑/删除, the form's 保存/取消, 恢复它, 导出 and 导入), Watch (every action; 添加 in the app
  bar is a link drawn as the kit's primary button; 忽略这一行 and 展开全部 are text buttons; the change filters and the
  page-block mode are the kit's segmented control), Recall (every action; the day's ‹ › and the find bar's ↑ ↓ are
  icon buttons with the kit's chevrons; the ⋯ menu's opener and its actions; the site list's ✕) and Mailsort (every
  action) use them. 删除-like actions are the kit's red text button.
- The apps' own primary, small, quiet, danger and icon button rules are gone (and Mailsort's dead review-answer
  rules). A plain `button` rule stays only for an app's own controls: Recall's hours, session rows, filter chips and
  capture list, Watch's page blocks, and the toast in every app (follow-up item 2).
- Recall's touch-target check keeps its own 44 px controls; the kit's buttons are 40 px on a touch screen.

## Checks

- The touched packages' tests, lints and `ui_check` (Links, Watch, Recall, Mailsort, the site), `//tools/css:check`
  and `//tools/web-controls/...` on the branch.
- Screenshots of every page of the four apps at 1440 and 390 dark from the built bundles.
- The full suite on the PR's `CI gate`.

## Next

- The toast (`handoff/ui-kit-followup.md` item 2).
