# Tasks parity: the web and the Mac app stay in step

Tasks has two clients, the web app (`tasks/web` with `packages/planning-ui`) and the Mac app (`tasks/mac`). They do
the same things and look and behave the same way. These machine checks keep them there; all run in
`//tasks/parity:check` (rules TASKS-PARITY and TASKS-UI-PARITY in [tools/rules/rules.toml](../../tools/rules/rules.toml)).

| What | Where | Fails when |
| --- | --- | --- |
| Features: what each client can do, and the API methods it calls | `features.toml`, `feature: <id>` comments, `check_features.py` | a feature is in one client only, or calls other methods there |
| Screens: which files draw each screen in each client, and their fingerprints | `ui.toml`, `ui_lock.json`, `check_ui.py` | one client's side of a screen changed and the other's did not |
| Elements: the parts of each screen (a field, a line of text, a button) | `[[screen.element]]` in `ui.toml`, `ui: <screen>/<element>` comments | a client is missing an element, or marks one ui.toml does not list |
| Shared facts: sizes, times, orders, date colours, behaviour cases | `fixtures/*.json`, read by the web's tests and the Mac's `ParityFixtureTests` / `UiSpecTests` | a client's value or rule differs from the fixture |
| Surfaces: every dialog, popup and menu, and what the main ones draw | `fixtures/surfaces.json`, `surface: <id>` comments, `check_surfaces.py`, the web's `test/browser/surfaces.spec.ts`, the Tasks Mac app workflow | an opening has no marker, a surface is open in one client only, or a pictured one differs in size, title, fields or buttons |

## Working on a screen

- **Change a screen in both clients in the same PR**, then record it: `python3 tasks/parity/check_ui.py --write-lock`.
- **A change that belongs to one client** (a phone gesture, a Mac window detail): record why, and the lock keeps the
  note: `python3 tasks/parity/check_ui.py --write-lock --screen <id> --why '<reason>'`. Repeat `--screen` for
  screens that share a reason; screens with different reasons take one call each (the run fails until every
  one-sided screen has its reason). "The other client will follow later" is not a reason: add a todo element
  instead. A client catching up with a todo it had is a reason ("web catches up with the Mac: …").
- **A new element** (a field, a badge, a line of text): add `[[screen.element]]` with `id` and `title` under its
  screen in `ui.toml`, and a `ui: <screen>/<element>` comment beside the code that draws it in each client. In TSX
  use `// ui: …` above a function or `{/* ui: … */}` in markup; in CSS `/* ui: … */`; in Swift `// ui: …`.
- **An element one client does not draw yet**: give it `todo = "web"` (or `"mac"`) and `why`, and leave that
  client's marker out. The check refuses a todo the list (`ui_todo_baseline.json`) does not have, so the list only
  shrinks. When the client catches up: add its marker, remove the `todo` and `why` lines, and
  `python3 tasks/parity/check_ui.py --write-baseline`.
- **An element only one client can have** (the menu bar, the phone tab bar): `only = "mac"` (or `"web"`) and `why`.
- **A new source file** goes into a screen's file list, `[only]` (draws nothing the other client has) or `[shared]`
  (data, models, helpers) of `ui.toml`; the check fails until it does. `[shared]` is not fingerprinted, so it holds
  only files that draw nothing: a `.css` file, a web file with `className=` or a Mac file with a `View` there fails.
- **The frame and the controls are screens too.** `shell` is the window around every page (web `App.tsx`,
  `styles.css`, the dialog frame; Mac `RootView.swift`, `Theme.swift`) and `kit` is the controls every page uses
  (`packages/ui-kit` on the web, `Views/Kit` on the Mac). A change to a shared control shows on every page, so it
  goes to both clients like any other screen, or records why with `--screen kit`. Other apps change `packages/ui-kit`
  too: their change still fails the Tasks check until the Mac follows or the why is recorded.
- **A shared value** (a size, a time, an order): put it in `fixtures/ui.json`, the web's `src/ui-spec.ts` and the Mac's
  `TasksKit/UiSpec.swift`, and read it from there in both clients' views.
- **What a batch writes and its Undo gives back** (`fixtures/undo-plan.json`) combines
  [the task and dependency rules](../../contracts/task-lifecycle-v2/README.md) with
  [selection and history](../../contracts/task-lifecycle-v3/README.md). After a contract change regenerate it with
  `bazel run //tasks/parity:undo_plan_sync_test -- --write --fixture "$PWD/tasks/parity/fixtures/undo-plan.json"`.
- **A text size**: `fixtures/ui.json` `type` names each text both clients draw (page title, sidebar rows, task rows,
  details title and values, the kit's sizes…) and its size, a CSS pixel to a point. The web declares it as
  `--type-<role>` in `src/styles.css` and its CSS uses `var(--type-<role>)`; the Mac draws `.font(.type(.role))`
  (TasksKit `TypeRole`). The web's page root stays at the browser's 16 px (Tasks' 14 px is the body's), so the
  component kit's rem tokens come out at the kit's own sizes, which the Mac kit draws too. Both test suites hold their
  table to the fixture and fail on a role neither draws.

The fingerprint ignores whitespace. The lock has a blank line between screens, so two branches that change different
screens merge without a conflict; two that change the same screen conflict on its line, and the second one records
the lock again after merging.

## Surfaces

A surface is a dialog, a popup or a menu. `fixtures/surfaces.json` lists every one both clients open, and the place
in each client's source that opens it carries `surface: <id>` (TSX: `// surface: …` before the element, or
`{/* surface: … */}` in markup; Swift: `// surface: …` before the call), on its line or up to eight lines above.
`check_surfaces.py` finds the openings (the web's `Dialog`, `KitDialog`, `ConfirmCard`, `MenuButton`, `dialog`, Base
UI `Menu`, `ContextMenu` and `Popover` roots and `role="dialog"`/`"menu"`; the Mac's `Overlays` `show`, `push`, `open`,
`replace`, `confirm` and `present`, `KitModal` and the details sheet) and fails on one without a marker, an id the
list lacks, and a surface one client never opens. A select is a control of the surface it sits on, not a surface of
its own.

- **A new dialog, popup or menu**: add `{"id", "title"}` to the list and the marker in both clients. If one client
  only can have it, `only` and `why`; if the other client does not open it yet, `todo` (that client) and `why`.
- **Its scene**: a surface with `scene` is opened in both clients over the same synthetic task and measured: its
  width and height (within `tolerance`), its `title` where given, every control that is not a button as
  `[kind, label]` (`fields`, in any order), and its buttons counted by kind (`buttons`; a Mac button style cannot read
  its own title, so buttons are not named). The kinds are listed at the top of the file. The web's
  `test/browser/surfaces.spec.ts` seeds the task, opens each scene and compares (`surfaces.ts` reads the page);
  the Mac's `PreviewSnapshots` opens the same scenes against the stand-in (a scene asks the view that opens a surface
  to open it, as a click would: that view carries `.opensSurface("<id>") { … }`), `Views/Kit/SurfaceAudit.swift` has
  the kit controls and surface roots report themselves, and the Tasks Mac app workflow runs
  `python3 tasks/parity/check_surfaces.py --reports <dir>` on what it wrote (its pictures are the workflow's
  `tasks-mac-surfaces-*` artifact; the runner's screen is shorter than 900 pt, so the snapshot run keeps the window
  at the size it asks for). The same run pictures every page and writes how many colours each page's own area has
  (`pages.json`); a page whose picture shows nothing fails. A new scene is added to both and to the spec in the same PR. Every delete confirmation
  is the same card in both clients: the web's `components/ConfirmCard.tsx` (the kit's confirm dialog) and the Mac's
  `Overlays.confirm`; a dialog with its own form is the web's host `Dialog` and the Mac's `KitDialogFrame` presented
  with `Overlays.present`.
- **The todo list**: a surface without a scene (`<id>:scene`) and one a client does not open yet (`<id>:web`,
  `<id>:mac`) are in `surfaces_todo_baseline.json`. A new one fails; when one is done,
  `python3 tasks/parity/check_surfaces.py --write-baseline` lowers the list.
- **A measured difference** is fixed in the client that drifted, never by widening the spec; change the spec only
  when both clients change on purpose.

## Seeing both clients side by side

Both clients run against the same synthetic stand-in, `tasks/mac/scripts/preview.py <port>` (no real data):

- **Mac**: build the app (`swift build` in a SwiftPM scratch package or Xcode) and run it with
  `TASKS_API_URL=http://127.0.0.1:<port> TASKS_SNAPSHOT_DIR=<dir> TASKS_SNAPSHOT_SIZES=1440x900,1080x1500`; it draws the
  scenes of `Sources/TasksApp/App/PreviewSnapshots.swift` into PNGs and quits.
- **Web**: `pnpm install --ignore-scripts` at the root, `buf generate` in `proto/`, the stand-in on 8798 and
  `npx vite` in `tasks/web` (it proxies `/api` there); drive the same scenes with Playwright at the same window sizes
  and a fixed clock.

Put the pairs next to each other before calling a screen done; anything that differs is either fixed in the same PR
or listed as a todo element.

The stand-in answers what the request asks where the screen depends on it: a GTD report covers the days asked
(default: the Sunday-to-Saturday week of its fixed today, 2026-12-11), `dates:previewDate` reads today, tomorrow,
next week, a weekday, `YYYY-MM-DD` and `every …`, and a key result's supporting tasks are the ones linked to it.
Plan's tasks include the steps Focus queues, so the Focus card shows the task a step serves.

Playwright in the repository can be newer than the Chromium a container ships (`/opt/pw-browsers/chromium`). Run the
browser specs there through an uncommitted config that spreads `playwright.config.ts` and sets
`use.launchOptions.executablePath` to that browser, with `-c <that file>`.
