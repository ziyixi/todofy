# Keep the simulated database outage in force for each failed write

Branch: codex/outage-write-order
Status: in-progress
Updated: 2026-12-23

## Remaining

Reproduce the race between a failed write and its follow-up transition, then preserve every original failure and assertion.
