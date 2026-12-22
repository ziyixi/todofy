# Newsletter: short items with their own small charts, engine half

Branch: claude/project-thread-upz0os
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- A brief is one paragraph (target 90–130 characters). Over 160 it goes through the existing repair and review; it is
  never cut. The bound is `workflow/brief_format.py`.
- Charts say what the text does not: four kinds (`bar`, `share`, `line`, `steps`), measured by `figures.py` for HTML
  tables. A chart whose numbers are all in the text, or that cannot be drawn clearly, is dropped and its story stays.
- Approved charts are frozen beside the draft as the publication's `figures`, at most four, each bound to its section. The
  draft's single `chart` is no longer set. Sections are grouped by subject after the lead story.
- `rendering.py` gives a template each story's subject heading, sources by site name, its measured figure, and the personal
  block as rows and chips. The plain text puts the personal block first.
- A template that does not use `chart` is checked as the new layout; the old layout still validates and renders.
- Up to 12 public items are accepted (was 8), and an edition may cite 64 packets (was 32).

## Next

- The content configuration still asks for 6 items and uses the old layout, where the new charts appear only in the plain
  text. Its change (new template, 11 items, editorial policy) is a separate pull request and must merge only after this
  engine runs on the VPS: the old engine rejects it and keeps the previous configuration.
- After that, the reminders: read the day's own context instead of only mail summaries.

## Check

The next edition after each release is delivered once, on time, with its charts under their own stories.
