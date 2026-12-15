# Tasks parity: the web and the Mac app stay in step

Tasks has two clients, the web app (`tasks/web` with `packages/planning-ui`) and the Mac app (`tasks/mac`). They do
the same things and look and behave the same way. Three machine checks keep them there; all run in
`//tasks/parity:check` (rules TASKS-PARITY and TASKS-UI-PARITY in [tools/rules/rules.toml](../../tools/rules/rules.toml)).

| What | Where | Fails when |
| --- | --- | --- |
| Features: what each client can do, and the API methods it calls | `features.toml`, `feature: <id>` comments, `check_features.py` | a feature is in one client only, or calls other methods there |
| Screens: which files draw each screen in each client, and their fingerprints | `ui.toml`, `ui_lock.json`, `check_ui.py` | one client's side of a screen changed and the other's did not |
| Elements: the parts of each screen (a field, a line of text, a button) | `[[screen.element]]` in `ui.toml`, `ui: <screen>/<element>` comments | a client is missing an element, or marks one ui.toml does not list |
| Shared facts: sizes, times, orders, date colours, behaviour cases | `fixtures/*.json`, read by the web's tests and the Mac's `ParityFixtureTests` / `UiSpecTests` | a client's value or rule differs from the fixture |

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
  (shell, data, helpers) of `ui.toml`; the check fails until it does.
- **A shared value** (a size, a time, an order): put it in `fixtures/ui.json`, the web's `src/ui-spec.ts` and the Mac's
  `TasksKit/UiSpec.swift`, and read it from there in both clients' views.

The fingerprint ignores whitespace. The lock has a blank line between screens, so two branches that change different
screens merge without a conflict; two that change the same screen conflict on its line, and the second one records
the lock again after merging.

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
