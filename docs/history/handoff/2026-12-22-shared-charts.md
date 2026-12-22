# One set of charts for the owner UIs

Branch: claude/project-thread-5maa8v
Status: merged
Archived: 2026-12-22

The owner approved the redesign of the owner UIs on 2026-12-22: every app but Tasks opens on one combined chart, and a
spot on a chart opens its own detail in a window. This branch adds what those pages are drawn with.

## Done

- `@ziyixi/ui-charts` ([README](../../../packages/ui-charts/README.md)): nine charts on small D3 modules, one way to
  hover, pick and use the keyboard, and the frame of an overview (facts, steps, board, panels, detail window).
- The component site shows each chart (图表) and a page put together from them (总览页); its `ui_check.json` covers both.
- `workspace_runtime_links` (tools/bazel/js.bzl) links a workspace package's npm dependencies beside a consumer's tests.

No app uses the charts yet; each app's page moves to them in its own pull request, which removes its hand-written chart.
