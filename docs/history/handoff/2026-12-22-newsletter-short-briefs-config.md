# Newsletter: short items with their own small charts, configuration half

Branch: claude/project-thread-upz0os
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `content-config/`: up to 11 public items (2 of them research), no deep read, 40 candidates.
- New mail template: the personal block first, stories grouped by subject, one paragraph each, sources by site name, and
  the four chart kinds drawn as table cells. The mail has one light look and declares `light only`: the owner dropped
  dark mode.
- The editorial policy, the reader profile and the selection prompt ask for many short items, each told in one flowing
  paragraph without printed labels.
- `test_edition_layout.py` renders a full synthetic issue with the production template and keeps it below the size at which
  Gmail cuts a message.

## Merge order

Only after the engine half runs on the VPS; an older engine rejects this configuration and keeps the previous one.

## Check

- The configuration sync on the VPS reports this revision as active.
- The next edition is delivered once, with up to 11 stories, and the run ends well inside its two-hour budget.
