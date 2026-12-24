# Review leftovers in the Newsletter console

Branch: claude/project-thread-6e3a5p
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24
Area: newsletter-console, newsletter, fleet, query-kit

## Done

- A run that is still at work is shown as at work: a step without an end no longer has a duration, the last row says
  queued or running, and the leads' way always has its card.
- Candidates are counted the same way on every page, and the archive stands apart from the external interfaces.
- Eight answers that no page read are gone from the contract and the engine; `proto/retired.json` names them.
- The console starts through `query-kit`'s `openPage` like the other React pages, and Fleet, Home and the console use the
  same words for the newsletter's settings.

## Checks after the release

None is open. While a run is at work some windows of the page 今天 still give numbers that are not final; the list of
review faults holds it.
