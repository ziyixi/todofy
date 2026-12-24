# Review leftovers in Tasks, on the web and the Mac

Branch: claude/project-thread-6e3a5p
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24
Area: tasks

## Done

- A window left open over midnight takes the new day; GTD comes back to its period and area after a day was opened; an
  empty Completed page says where finished repeating tasks are; every date is in English whatever the device's language.
- A planning change that was not saved keeps saying so until it is, and a goal another device changed is read again.
- Undo of a repeating step is one write, and a listing no longer counts completed matches it does not show.
- Mac only: opening another task keeps the form of a new task, a dragged section or project does nothing, and Add task on
  a day of Upcoming starts without an old time.

## Checks after the release

The Mac workflow (`tasks-mac.yml`) compiles and tests the Swift part and publishes the app from main. Home names the state
"no runner" when GitHub gives it no macOS machine; Deploy runs it again by itself.
