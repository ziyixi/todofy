# Newsletter Content Config: retry 5xx job listings

Branch: none
Status: merged
Archived: 2026-12-14
Area: newsletter, ci
Check: actions: content-config.yml since=2026-12-14 branch=main

## Done

- `Newsletter Content Config` failed on main pushes that change no content: its engine search walks back over many CI
  runs to the last Newsletter image publish, and GitHub's jobs listing for one heavy run timed out (HTTP 502).
  Nothing was published either way. Since #225 it retries its GitHub reads (GET only, 50-job pages).
- From 2026-12-03 12:50 UTC to 2026-12-07, 57 of its 60 runs succeeded, 2 skipped and 1 failed (2026-12-04 01:16
  UTC, 83 s into `plan`, no reason printed), which fits a read that used up its three attempts.
- `docs/history/handoff/2026-12-07-ops-closeout.md`: a read now makes up to five attempts (waits of 2, 5, 15 and
  30 s), a connection lost mid-response is retried like other lost connections, the publish job's limit is 10
  minutes, and the failure line carries a release error's fixed reason (at most an HTTP status).

## Remaining

Check `Newsletter Content Config` on `main` through 2026-12-14: every run succeeds or skips; a failure prints a fixed
reason, never a traceback. Then archive this file.

## Auto-archived

- 2026-12-14: probe satisfied (content-config.yml succeeded on 2026-12-14 (20 run(s) >= 1)).
