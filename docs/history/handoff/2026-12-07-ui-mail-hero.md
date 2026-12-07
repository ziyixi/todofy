# Mail Hero on the shared look

Branch: claude/project-thread-6286of
Status: merged
Archived: 2026-12-07

## Done

- Mail Hero (邮件 › 收件) imports the shared tokens and shell first. Every colour in its stylesheet now names a
  `--pc-*` token (the old dark teal sidebar, its 320 literal colours and Inter are gone); the stylesheet was
  pretty-printed once so later diffs stay readable.
- The left sidebar and breadcrumb became the shared app bar: the app switcher in place of the name, five tabs
  (投递概览 · 收件箱 · 投递记录 · Webhook 目标 · 设置, failed deliveries counted on 投递记录), and the pause notice and
  the receive-address pill at the end. 接入指引 stays reachable from the footer and from the address pill while the
  address loads.
- Content sits in the shared 1232 px column with compact density (14 px body), the browser tab reads
  `页 · 邮件 › 收件`, and the phone layout (under 720 px) puts the tabs on their own scrolling row.
- Mail Hero stays light for now; it joins the night scheme with the site-wide step.

## Checks

- `//mail-hero/web:check` (tests, lint, types, JS budget) passes locally; a test covers the switcher, the five tabs and
  the page title.
