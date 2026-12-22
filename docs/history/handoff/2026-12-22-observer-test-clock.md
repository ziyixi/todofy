# The observer's report test does not read the clock

Branch: claude/observer-test-clock-1797957466
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

`TestALongReportLosesItsOptionalPartsOneByOne` (`platform/go/observer`) encodes a report once for each limit from 2048
bytes down and lists the parts it lost on the way. Every round took the current time, whose text has three digits less
when the nanoseconds end in zeros, so now and then a shorter limit lost less than the one before and the list named
"no use" and "no metrics" twice. It failed `main`'s check group on 2026-12-22 16:31Z. The test now has one fixed time.
