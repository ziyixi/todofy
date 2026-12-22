# Old failures leave the mail pages, rows show the current page

Branch: claude/project-thread-5maa8v
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Mail Hero: a background job given up on keeps its row, so an old one put a yellow line on every mail page for good. The
  coordinator's status also counts the ones of the last seven days (`failed_recent`), and only those raise the line. The
  setup page and the operations report count them all, as before.
- `@ziyixi/ui-shell` exports `showCurrent`, which the suite bar uses already, for an application that draws its own rows of
  links: on a phone the page shown then stands in its row.
- The runtime test of the daily snapshot waits until the next day is armed; it read the state between the two and failed
  once on a slow machine.

## Checked

- Locally: every test of `//mail-hero/worker`, `//mail-hero/web` and `//packages/ui-shell`.
- After the release: the mail pages show no yellow line unless a job failed within the week.
