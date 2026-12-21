# Web Container Queries, Transitions, Validation, and ES2023 Cleanup (W3)

Branch: feat/web-container-transitions-es2023
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Added `:user-invalid` field styling and progressive `withViewTransition` helper in `@ziyixi/ui-kit`, wired into `dashboard/web` and `ui/web` route transitions.
- Added `@container` (`container-type: inline-size`) on Dashboard cards, `content-visibility: auto` on Recall non-table result items, and progressive `@supports (interpolate-size: allow-keywords)` `<details>` smooth expand/collapse transitions.
- Guarded CJK IME composition Enter in `packages/planning-ui/src/FocusEntries.tsx`.
- Replaced 17 copying array `.sort()` / `.reverse()` / reverse-`.find()` sites across public web apps and packages with ES2023 `.toSorted()` / `.toReversed()` / `.findLast()`.
- Updated `tasks/parity/ui_lock.json` for web-only changes.
