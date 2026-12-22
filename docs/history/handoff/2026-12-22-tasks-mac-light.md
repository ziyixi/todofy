# Tasks for Mac: one, light look

Branch: claude/project-thread-5maa8v
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner never uses dark mode and wants it gone from every app (2026-12-22). This is the Mac half; the web pages follow
in their own changes once the new pages are out. The light look stays exactly as it was.

## Done

- `tasks/mac/scripts/gen_tokens.py` writes one value for each colour and no longer reads the web's night block, so that
  block can go later without touching the app. All 140 colours and every size are the values they were in light.
- `NSRequiresAquaSystemAppearance` in `tasks/mac/Config/Info.plist` keeps what macOS draws (title bar, frosted panels,
  text selection, the update window) light too, whatever the Mac is set to. The widget uses the same colours on its own
  background, so it is light as well.
- The menu bar icons are templates that macOS tints for the menu bar; they still suit a dark one.
- The preview pictures no longer have a dark option (`PreviewSnapshots.swift`).

## After release

- With the Mac set to dark, the app's window, menus and dialogs are light and the menu bar icon is readable.
