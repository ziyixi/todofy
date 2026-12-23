# Recovery inputs and drill results

Branch: codex/h40-recovery-checks
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

Generate provider import IDs by resource kind and keep the current installer's accepted settings when writing
a fresh output from an older input. After successful installation, restore checks and K3s upgrade assertions
reject a change. A pull timeout or host command failure still reports a broken run.

The synthetic tests first reproduced invalid import segments, a reader rejection and four incorrect retryable
verdicts. The bootstrap suites, offline service drill and type checks passed after repair. The clean-host drill
target also builds a Linux Go program that uses Statfs_t.Frsize, which is unavailable on macOS.
Use the Linux CI result for that target. No real imports, installation or upgrades were run locally.
Follow the main checks after merge.
