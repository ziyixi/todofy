# Tasks Mac views set their starting state before the first draw

Branch: claude/project-thread-ivujgt
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- The start-ahead bug (7 days reopened as "7 weeks") came from a `@State` set in onAppear: inside an `if`, SwiftUI
  ran the number box's onAppear first and the box kept the old value. Five other views set their starting `@State`
  the same way: KitNumberField (its text), TaskTreeRow (remembered expansion), TaskDependenciesSection (edges and
  etag), GoalEditorPanel (the drafts) and MailCategoriesPanel (the drafts). Their bodies read that state directly, so
  they redrew (at worst a first frame empty or collapsed); none showed a stale value like the start-ahead field. They
  now set it in init; GtdPage derives its tab from the route in body. KitLoading's pulse keeps its onAppear with an
  `// appear-state:` exception (an animation has to start after the first draw).
- Rule MAC-APPEAR-STATE: `tasks/mac/scripts/check_appear_state.py` flags assignments to `@State` inside
  `.onAppear { ... }`; `//tasks/mac:appear_state_test` runs it over the sources and
  `//tasks/mac:appear_state_check_test` pins it on synthetic cases, including the old start-ahead field. Registered in
  `tools/rules/rules.toml` and cited in root AGENTS.md.
- `Tests/TasksViewTests/KitNumberFieldTests.swift`: the box shows its value on the first layout, 0 as empty, and
  follows a value changed elsewhere.

## Remaining

- None on the branch. Its release taking itself onto the owner's Mac is item 1 of `handoff/tasks-mac-followup.md`.

## Evidence

- On the owner's Mac (SwiftPM scratch over the branch sources): the app and tests build; TasksKitTests (24, one
  skipped) and TasksViewTests (5) pass. The checker flags the old sources (the start-ahead field and the five views)
  and passes the branch.
- Branch CI green: `//tasks/mac:appear_state_test` and `:appear_state_check_test` pass, and the macOS runner ran
  TasksViewTests (5 tests, 0 failures).

## After release

- This release is the first after the self-update change: the owner's app must take it by itself (follow-up item 1
  of `handoff/tasks-mac-followup.md`).
