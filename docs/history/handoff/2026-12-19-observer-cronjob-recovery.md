Branch: fix/observer-cronjob-recovery
Status: merged
Updated: 2026-12-19
Archived: 2026-12-19
Area: platform

## Done

- Updated `platform/src/personal_cloud/observer/discovery.py` so `DiscoveryClient` also performs an optional read of `status.phase=Succeeded` Pods with `fleet.ziyixi.science/workload` (failing alone without degrading inventory), and clears a `degraded` CronJob when a `Succeeded` Pod for the same workload completes after `lastScheduleTime` and after any newer `Failed` Pod.
- Persisted active CronJob recovery timestamps atomically in `FLEET_STATE_DIR/cronjob-success.json` (`platform/src/personal_cloud/observer/collector.py`) so recovery survives Pod TTL cleanup until Kubernetes's own `lastSuccessfulTime` catches up or a newer scheduled run fires.
- Added unit tests in `platform/tests/observer/test_discovery.py` and `platform/tests/observer/test_collector.py`, and documented the behavior in `fleet/observer/README.md`.

## Verification

- Local Bazel: `//platform/...` tests, Ruff check/format, Python type checks, and handoff checks passed.
- Post-merge check: after `platform-observer` rolls out, Fleet clears `workload_job_failed` for any CronJob whose out-of-band release/manual recovery Pod succeeded after its last failed schedule.
