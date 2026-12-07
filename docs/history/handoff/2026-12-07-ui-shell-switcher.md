# Shared app switcher, Home first

Branch: claude/project-thread-6286of
Status: merged
Archived: 2026-12-07

## Done

- New `packages/ui-shell` (`@ziyixi/ui-shell`), framework-free: the app switcher (the current app's chip and name
  as a button that opens every owner app by group, keyboard and pointer dismissal), the app list with one name per
  app, and `shell.css` (chips on identity hues, the switcher, `.pc-appbar` and `.pc-tabs` for apps that adopt the
  shared bar). Links are built from the page's own zone, so no absolute URL enters a bundle.
- `.github/scripts/test_ui_shell_apps.py` checks each switcher line against the app's app.toml entry (icon, accent)
  and its Worker's Custom Domains, and that every Home app tile has a line.
- Home's name in its bar is now the switcher; the keyboard order test includes it.

## Next

- Each remaining owner UI puts the switcher where its name is while it moves onto the shared tokens.

## Evidence

- Local Bazel: `//packages/ui-shell:check`, Home's web lint, typecheck, unit tests and bundle (dist same-origin
  check) passed; a Playwright render of the open switcher on Home's bar at 1280 and 390 px looked right.
