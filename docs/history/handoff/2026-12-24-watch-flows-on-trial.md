# The two Watch flows on trial, with their three faults fixed

Branch: claude/project-thread-vk74dy
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## What was wrong

Found by reading the live state and running the engine on synthetic data, before any real run had happened:

- Both paths were active. A change of a watch that notifies would have made a task here and one from Watch.
- `page_broken` told of a muted watch, and neither `start.from` nor a restore's time held an earlier failure back: the
  engine compared only the time of a change.
- A task carried the change's summary or the model's reason, and a watch's name even when it holds the watched address.
  Watch's rule allows neither.

## Changes

- `trial: true` in a flow file: it polls, asks the model and keeps the run, but a step that would change another app is
  not carried out; the run ends as 「没打扰你」. A flow that starts by itself needs `trial` or `start.from` to compile.
- `start.from` and a restore compare when the thing happened: a change's confirmation, a failure's first failed check. A
  run left over from before `start.from` sends nothing.
- `page_broken` skips a muted watch. A task about a page holds its name and link; the definition check refuses the rest.

## Evidence

- `flows/faults`: the production bundle runs `page_changed` (worth a look, not worth it, no interest given, muted) and
  `page_broken` (broken, muted, failed once) from the poll to the last step; any call of Tasks fails the test.
- `flows/worker/test/engine.test.ts`: the same two files with `start.from` in place of `trial`, so the state after the
  cutover: one task from T on, none for earlier ones, for a restore, or for what the trial left.
- With the hold, the failure time or the mute taken out on purpose, these tests fail.

## Left open

The cutover itself: [2026-12-24-watch-notice-path-removed.md](2026-12-24-watch-notice-path-removed.md).
