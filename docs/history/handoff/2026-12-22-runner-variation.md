# CPU bounds above the runners' variation, and no retired names left

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

- main's CI of 80eda99d6 was red for two CPU numbers of an isolate's first request that read 0.5 % and 2 % over their
  bounds on one slow runner; Home's first tick read 98 % of its bound there. The change it tested touches none of them.
- `RETIRED_BINDINGS` still named four bindings that Home, Mail Hero, Todofy and the website's relay gave up. All four
  have been released and verified without them since.

## Done

- The bounds of the Newsletter console's first request (7.5 ms), Mail Hero's first Ops call (11 ms) and Home's first tick
  (26 ms and 0.5 ms a source) stand about a fifth above the highest of 17 to 20 CI runs of that day. The three go up and
  down together from run to run, so it is the runner that differs.
- `RETIRED_BINDINGS` is empty. Its tests use names of their own, so an entry can come and go without them.
