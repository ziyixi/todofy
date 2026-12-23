# Keep horizontal chart readings under a finger on phones

Branch: codex/h40-chart-reader
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The current shared reader already follows a tap even without a preceding pointer move. The timeline and spark
surfaces now both allow vertical page panning while keeping sideways reading in the chart. No other gestures change.

The original tap tests passed. At 390 px both new Chromium cases read the right area on tap but returned auto
for the touch action. After repair 14 browser cases and all 17 chart, browser, CSS, task parity and handoff
targets passed without cached results. Follow normal release checks for the UI consumers.
