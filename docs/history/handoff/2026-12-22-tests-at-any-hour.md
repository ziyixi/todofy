# Fault tests pass at any time of the day

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

A fault test runs a service in real time, and some services do things at a time of the day. Four tests passed only
because no build had run at the wrong hour yet:

- Todofy's morning reports, from 12:46 to 13:46 UTC: the next morning was almost a day away, so the synthetic mail was
  older than the report's 24 hours. It turned a merge train red (repaired in that train).
- Tasks' status, from 14:00 UTC until midnight in the account's time zone: past 06:00 local time Tasks asks Todofy for the
  day's count, and the test had no answer for it.
- Home's budget of calls, from 23:30 to 00:30 UTC: Home looks at its configuration from 02:00 on, so none of the test's
  three rounds made the calls it expects.
- Watch's silent evidence bucket, from 10:03 to 11:23 UTC: the daily backup came between the test's two checks and waited
  for the same bucket, which took the test past its ten seconds.

## Done

- `SERVICE_TEST_TIME=23:58` (`bazel test --test_env=…`) runs a Worker's fault tests as if it were that time (UTC), for the
  test and the service alike (`tools/service-kit/testing/src/time-of-day.ts`). A VPS program reads the machine's clock.
- `untilUtc('16:00')` for a test that waits for a time of the day.
- Home's budget test starts at 16:00 UTC, when everything a round may do is due, which is also the hardest hour for the
  budget. Tasks' status test has Todofy answer. Watch's test starts at noon, after the daily backup.

- Home's test of four pages without their neighbours no longer fails now and then: it waited for one refusal after the
  other, and a page refused before its turn was a rejection nobody handled (seen in the new account drill of that day).

## Checked

The option itself: the unrepaired Todofy test passes at 09:00 and fails at 13:10, whatever the real time. All 27 fault
test targets of the Workers ran at 23:58, 07:58 and then at 00:30, 02:10, 05:30, 10:30, 14:05, 16:10 and 19:30; only the ones
named above failed. They pass now: Home, Tasks and Todofy at 23:58 and 14:30, Watch at 10:30, 11:59 and 23:58.
