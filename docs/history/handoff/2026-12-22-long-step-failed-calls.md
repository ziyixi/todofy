# Failed calls of a long step

Branch: claude/request-failed-calls-1797973489
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The trace store counted a request's failed calls from the export that brought the request alone. A step longer than a
  few seconds sends its calls in earlier exports, so the list on 请求追踪 showed no failed call for it, while its own page
  did. The store now adds the trace's other exports, those before the step and those after it.
- No table changes. Rows stored before this release keep their count; an archived day that is opened again is counted
  anew.
- Checked: `//traces:check`, with a runtime test of calls that arrive before, with and after their step, and twice.
