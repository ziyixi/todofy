# Every app's switcher lists the private apps too

Branch: claude/project-thread-qm1xbf
Status: merged
Updated: 2026-12-13
Archived: 2026-12-13

## Why

The app switcher's public list (`packages/ui-shell/src/apps.ts`) is generated from the public app.toml files and never
names a private app, and each private app added only itself to its own page (`extra`). So the public apps' switchers,
Home's included, listed no private app, and the private apps listed different sets.

## Done

- `@ziyixi/ui-shell`: rows carry `order`; `rows.ts` checks a private row strictly and merges the lists by group and
  order; `page.ts` reads the rows a Worker wrote into the page (`<meta name="pc-shell-apps">`, kept in localStorage
  for a load without them); `inject.ts` asks Home and writes the meta (`withShellApps`, `shellAssets`,
  `privateShellApps`), five minutes per isolate, unchanged page when Home is slow or fails. Icons `calendar-clock`
  and `upload-cloud` added, so every icon Home's registry allows is one the switcher draws.
- Home: `ShellApps` WorkerEntrypoint (`src/shell-apps.ts`) answers the private rows from the private catalogue's new
  `switcher` places (`src/shell-rows.ts`, checked when the catalogue is parsed, so a bad registration fails Home's
  deploy). Home writes them into its own page.
- `.github/scripts/private_catalog.py` adds `switcher` (each private app's `[platform.switcher]` group, order and its
  one page entry) next to `capabilities`.
- The 12 other owner Workers bind `SHELL` → `home`/`ShellApps` and write the rows into their page (Storage passes them
  to `switcherHtml`). `worker-kit`'s `assets` option takes any `fetch(request)` source.
- Each Worker's own `wrangler-config` test names the `SHELL` binding exactly; the Tasks browser and import tests,
  which bundle the Worker, carry the `@ziyixi/ui-shell` link.
- Guard: `.github/scripts/test_ui_shell_apps.py` fails when a switcher app's Worker does not bind or write the rows,
  when Home allows an icon or accent the switcher cannot draw, or when the groups or bounds differ.
- Rebuild plan regenerated: on a fresh account `home` is now a placeholder first (it answers no rows, so pages show
  the public list until Home's real release).

## After merge

- Private repository (its own handoff): give the second private app a switcher place and a page entry, and pass both
  private apps' own pages the same generated rows as `extra`; then the parent pin, in its own pull request.

## Checks after release

- Every owner app's switcher lists the private app(s) in 研究, in the same order as Home's (page source has the
  `pc-shell-apps` meta with the rows).
