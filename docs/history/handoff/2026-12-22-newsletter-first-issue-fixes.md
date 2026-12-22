# Newsletter: fixes after the first issue in the new layout

Branch: claude/project-thread-upz0os
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `NewsletterBridge.context` also answers the open tasks the owner only put on today (`kind: planned`). The first issue
  said there was nothing to remind of while such a task was due. The newsletter prints at most three of them and counts
  the rest; overdue tasks and later days stay with the morning brief.
- A bar chart marks what its first row names, the story's subject, instead of the largest number. "design method" labels
  are a grouped comparison: the same method is marked in every group, and the groups stand apart.
- The chart guidance asks for the comparable numbers and process changes that the short text leaves out, so that more
  stories get a chart that adds something.

## Merge order

None. An engine from before this change prints a planned task as due that day; the configuration's template reads the new
`gap` only where it is defined.

## Check

- The issue of 2026-12-23: tasks planned for that day are in the block, `day_brief` marks them `in_newsletter`, and the
  marked bars are the story's subject.
