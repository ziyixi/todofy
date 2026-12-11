# Newsletter trigger waits out a VPS release

Branch: claude/project-thread-epkv3h
Status: merged
Archived: 2026-12-11

On 2026-12-11 the 06:00 run finished its edition, but no mail went out and the `newsletter-daily` Job failed (Fleet
`workload_job_failed`, its first real catch). A VPS release ran 06:25–06:28 PT while the run was writing: between
two workflow steps the release froze the deployment gate and restarted the Newsletter service (the run's publish step
resumed in the new process 45 s later). The trigger polls the run every 10 s and ended at the first failed read
("Read outcome unknown"); `backoffLimit: 0` and one schedule a day meant nothing picked the delivery up again, so the
edition stayed `not_requested`. A send during the same window would have met the gate's 503 `deployment_draining`
and ended the same way.

Newsletter's own signal is `newsletter_delivery_overdue`, 28 h after the last accepted delivery: it would have warned
only at 10:27 PT. The run itself succeeded, so nothing else in Newsletter was red.

## Done on this branch

- `newsletter/src/newsletter/trigger.py`: a request the service certainly did nothing with is sent again after a
  pause, inside the shared deadline: a refused connection, a name that did not resolve, and the gate's exact 503
  `{"error":"deployment_draining"}` (its `Retry-After`, at most 60 s). Reads change nothing, so any transport failure
  or 5xx of a read waits and reads again. Every other doubt about a POST still ends the invocation as an unknown
  outcome, and the send keeps its fixed request key.
- `platform/k3s/newsletter/daily.yaml`: schedule `0 6-9 * * *`. The 07:00–09:00 invocations reuse the daily request
  key, so they return the same run, send only an edition whose delivery was never requested, and end at once when it
  was; `Forbid` skips an hour while the 06:00 invocation still waits.
- Newsletter docs: 06:00 start (they still said 07:00) and the hourly resumption.

Tests: `newsletter/tests/test_trigger.py` (restart during polling, gate refusal and refused connection on the start
and the send, other 503 bodies still final, read 4xx still final, deadline bound).

The natural-run checks are in `handoff/newsletter-trigger-release-window-acceptance.md`.
