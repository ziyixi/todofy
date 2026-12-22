# Backup test with days that age out

Branch: claude/project-thread-wn5opx
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Todofy's backup test wrote a report dated 2026-09-28 and compared the restored copy with the source. The Worker deletes
  reports after 90 days, so from 2026-12-28 (UTC) the row would have left the source during the test and the test would
  have failed on every branch that runs it. The report and the metrics row (kept 400 days) are now dated yesterday.
- Found by running the tests with the clock at 2027-01-02, after [the first round](2026-12-22-year-end-dates.md).

## Checks after the merge

- None. Only the test changed.
