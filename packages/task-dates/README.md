# Task dates

The Tasks Worker uses this package to parse scheduled dates and advance supported
recurrence rules. It wraps the pinned `chrono-node` and `rrule` packages with the app's calendar-date and
timezone semantics. It owns no storage, network calls or scheduler.

`previewDate` produces an explicit date, optional instant/timezone and recurrence; `advanceOccurrence` (and
`nextOccurrence`) advances that schedule after completion, decrementing `COUNT` or returning `null` once `COUNT=1`
or `UNTIL` is reached. Unsupported rules reject instead of silently changing a task's meaning.
Text that counts from this moment ("in 2 hours", "now") needs the current time, on the reference day; without it,
or on another day, it is refused.
The rules are intervals of days, weeks, months or years, named weekdays, `every weekday`, `every weekend`, aliases
such as `daily` and `quarterly`, RFC 5545 RRULEs without sub-day times (including monthly nth/last weekday, first/last
weekday or weekend day via `BYSETPOS`, multi-day `BYMONTHDAY`, yearly multi-month `BYMONTH`, date-only `UNTIL=YYYYMMDD`,
and `COUNT=1..999`), fixed annual dates such as `every 1st Jan`, natural phrases (such as `every 2 months on the 1st
saturday`, `every 1st and 15th until 2027-12-31`, `every saturday for 6 times`), and named biweekly dates such as
`every 2 weeks Tue`. The zero-dependency subpath `@ziyixi/task-dates/recurrence` exports the shared parser,
serializer, human-readable label, and 0ms local schedule preview used by `tasks/web`. `every day`, `every week` and
an interval written with `every!` count from the
completion; the others keep their calendar. `every 30th` uses February's last day (28 or 29), then returns
to the 30th in March; completing it late skips past occurrences and keeps the fixed monthly schedule.
`clampMonthEnd` gives typed or imported monthly and yearly interval rules (`every month`, `quarterly`, `every year for
5 times`, `RRULE:FREQ=MONTHLY`) anchored after the 28th the same last-day behaviour and keeps their end, so a rule on
the 31st or on Feb 29 never skips a month or a year; a completion-based one (`every! month`) keeps its text and takes
the last day when it is completed on such a day. A rule that names its days and repeats every two or more weeks,
months or years keeps its rhythm when one occurrence moves to another day: `recurrenceAnchor` gives the date its
interval still counts from, which the caller stores and hands to `nextOccurrence`. `daysBetween` lets the Worker move
a deadline with its occurrence.
Run `bazel test //packages/task-dates:check` for acceptance and `bazel build //packages/task-dates` for the package.
Package scripts delegate to Bazel; a frozen pnpm workspace install links the source exports for development.
