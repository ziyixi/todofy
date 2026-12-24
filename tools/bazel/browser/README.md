# Browser checks

The toolchains provide official Playwright 1.66.1 browser archives with SHA-256 pins for macOS arm64 and Linux amd64:
Chromium headless shell revision 1260 (Chrome 161.0.8219.4), and WebKit revision 2413 (27.2). Repository definitions
record the platform URLs and hashes. A Playwright update must update and validate the matching browser inputs.
Tests select their own declared registry before importing Playwright; no test downloads a browser or uses an owner's
normal browser cache/profile.

```sh
bazel test //tasks/web:browser_tests
bazel test //website/tests/e2e:tests
bazel test //recall/extension:browser_tests
```

Tasks keeps its original spec/config and ephemeral D1 backend. Other projects use the generic `browser_test` macro:
it uses the same pinned Chromium registry and output handling but starts no server, so a spec serves its built files
and a synthetic API itself (`page.route`) and needs no fixed port. Its project links the locked `@playwright/test` and,
for accessibility checks, `@axe-core/playwright` from the shared `tools/bazel/js-deps` importer; a private repository
loads the macro from this module and passes its own labels. Website checks its explicit empty/fixture exports and
route contracts. Recall runs the built options/background/probe code with real WebKit DOM, IndexedDB, image encoding
and gzip behind a synthetic extension API bridge. The latter does not establish Orion iOS API or suspension behavior.

Every web UI (Tasks too, beside its own suite) uses one shared check, `ui_check()` (in this module's `defs.bzl`): `tools/ui-check/ui.spec.mjs`
serves the package's built bundle and the synthetic API answers of its `ui_check.json`, opens each page the config
names at 1440 px and 390 px with the system set to dark, and fails on a page that turns dark, a serious or critical
axe violation (WCAG 2.1 A and AA), a page-wide horizontal scroll, an app switcher that is not where every other app has
it, a page or console error, or a request nothing answers. A screenshot of each view goes to the test's outputs
(`ui-check/<page>-<view>.png`). The config's `known` list freezes findings older than the check (only a new one fails).
`.github/scripts/test_ui_check_coverage.py` holds every package that bundles a UI to having one. A service worker is
blocked there.

`open_check()` beside it runs `tools/ui-check/open.spec.mjs` with that worker, on the first page of the same config: opened
from the device and scrolled down, the page must stay as it is and where it is when other answers come, reads fail once,
a new release is out or the login has to be renewed. The config's `changed` is a text of the answers that this page shows,
and the one that stands in its place in the other answers. `tools/ui-check/site.mjs` stands for the service and the login; its
spec needs local ports. Home and Storage have it, one for each way a page takes new answers in
([offline shell](../../../packages/offline-shell/README.md#an-app-that-opens-at-once)).

Adapters canonicalize declared specs because Playwright discovery skips symlinks, use the registered Node/tool inputs
and put traces/reports in test outputs. Browser profiles are temporary. Shared-port Tasks cases are exclusive and CI
runs each browser shard with `--local_test_jobs=1`, on its own runner.

Ephemeral Linux CI prepares OS libraries with the composite action
[`browser-packages`](../../../.github/actions/browser-packages/action.yml): Chromium's, or WebKit's too for a browser
group that holds a test tagged `webkit` (`tools/bazel/ci/browser_host.py` names them). The public browser groups, the
new-account drill and the private checks whose selected targets include a private `*browser_test` use it. It installs
the packages the daily Dependency audit kept in the Actions cache when they give every library asked for, and otherwise
runs `bazel run //tools/bazel/browser:install_chromium_dependencies` or `:install_dependencies`, that same locked
Playwright CLI. The website release runs `:install_chromium_dependencies` itself and always asks the mirror: it holds
production secrets, and such a job restores no shared cache a test could have written. These are explicit host
preparation operators, separate from the pinned browser archives and ordinary checks. They are not installation
commands for the owner's Chrome or phone. Playwright refreshes every apt source first, and the GitHub-hosted Ubuntu
image carries a `packages.microsoft.com` source no browser library comes from; when that host answers 403 the refresh
exits 100. So on a GitHub-hosted runner (`RUNNER_ENVIRONMENT=github-hosted`, discarded after its job) both operators
remove the apt source files that name that host before they run `playwright install-deps`
([`install_dependencies.py`](install_dependencies.py)); on any other machine they change no source.
