# Plan: steps already planned this week stop dragging from the tray

Branch: claude/project-thread-4ajsj3
Status: merged
Archived: 2026-12-07

## Done

- Week's Next steps tray: a step already queued on a day of the shown week is greyed out (faded content, dashed
  card, area edge kept), says "Planned <day>", and its card and grip no longer drag. It still opens and completes;
  it moves between days from its calendar card. `onDragEnd` also refuses a tray drop of a queued step, so it is
  never planned twice from the tray.

## Evidence

- Local: planning-ui vitest (37 files, 348 tests) and `tsc`; Tasks Playwright planning-drag, planning-journeys,
  planning-native, planning-quick-time, planning-readiness, plan-layout, next-step-estimate and plan-completion
  against the synthetic local Worker. Full Bazel suites left to CI.
