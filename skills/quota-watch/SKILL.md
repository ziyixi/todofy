---
name: quota-watch
description: Monitor Claude subscription 5-hour and weekly quota limits in the background via the official CLI, pause parallel worker threads cleanly before exhaustion, and resume after reset without manual owner intervention.
---

# Quota Watch

Watch Claude subscription plan utilization in the background without burning conversation turns, pause worker threads
cleanly at configured thresholds, and resume automatically after the 5-hour window resets.

## Defaults and Rules

- **Thresholds** (configurable flags; keep these defaults unless the owner explicitly changes them):
  - 5-hour window: `--five 0.85` (85%)
  - Weekly window: `--week 0.90` (90%)
- **Official CLI only**: `read_quota.py` sends one minimal Haiku request (`< $0.0003`) through the signed-in `claude`
  CLI. Never copy authentication tokens, call undocumented HTTP APIs, enable paid overage, or register new scheduled
  cron jobs for quota polling.
- **Execution environment**: only works inside a thread where the `claude` CLI is signed in (an unsigned container cannot
  read plan utilization). The `stream-json` rate-limit fields are not part of public CLI documentation and may change.

## Running the Watcher

Start `watch.py` as a background command from a coordinator thread. Its exit wakes the thread that launched it with one
JSON line on stdout:

```sh
python3 -I watch.py --five 0.85 --week 0.90 --minutes 110 --log /tmp/quota-watch.jsonl
```

For a single immediate check (for example, right after waking up from a reset timer):

```sh
python3 -I read_quota.py
```

### Exit Events (`why`)

| `why` | Meaning | Coordinator Action |
| --- | --- | --- |
| `five_hour_level` | 5-hour utilization reached `--five` | Tell all active worker threads to push code, update progress, and stop. Schedule a **single** wakeup at `wake_at` (`resets_at` + 3 minutes). |
| `weekly_level` | Weekly utilization reached `--week` (checked before 5-hour because it lasts longer) | Pause ad-hoc worker threads for the rest of the weekly window; keep only essential scheduled runs. |
| `time_is_up` | `--minutes` elapsed below both lines | Restart `watch.py` in the background. |
| `cannot_read` | 10 consecutive readings failed | Check CLI sign-in in the thread and report the error class. |

## Wakeup and Stale-Log Recovery

1. **On wakeup after `five_hour_level`**: run `read_quota.py` once.
   - If utilization is below `--five` (and weekly is below `--week`), restart `watch.py` in the background and signal
     paused threads to resume.
   - If utilization is still at or above `--five`, wait 10 minutes and check once more before resuming.
2. **Stale watcher detection**: `watch.py` polls every 5 minutes (and every 1 minute when close to a threshold). If the
   `--log` JSONL file has not been updated for more than **15 minutes**, assume the background watcher exited and
   restart it.
