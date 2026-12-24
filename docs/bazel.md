# Bazel

Application roots are the public build interface. `bazel build //tasks` produces the complete Tasks release;
`bazel test //tasks:check` checks it. Frontend, Worker, shared-library and generated-code targets underneath retain
fine-grained dependencies for caching and affected-test selection.

## Package ownership

Each directory keeps its main interface. Implementation targets live beside the sources, tests or scripts they own:

```text
tasks/BUILD.bazel          tasks, check, config, release
tasks/web/BUILD.bazel      bundle, lib, typecheck, check
tasks/web/src/BUILD.bazel  source modules and colocated unit tests
tasks/worker/BUILD.bazel   lib, compiler/configuration inputs, check
tasks/worker/src/BUILD.bazel
tasks/worker/test/BUILD.bazel
```

Parent targets aggregate child targets through explicit labels. Related modules with a dependency cycle stay in one
source target. Generated proto outputs remain with their generator packages; output path components do not create
source packages. Existing public build and operator entrypoints stay available.

The shared definitions in `tools/bazel/` cover Python test runners, project-scoped JS/browser tests, Wrangler archives,
source copies and public source audits. BUILD files still declare business dependencies, fixtures and execution limits.
Test helpers' `project` is the original runtime working directory, independent of the test target's owning package.
Each BUILD file of a Worker app is one call of `tools/service-kit/worker.bzl`, which writes the targets below it:
`worker_app` in the app's root, `worker_code`, `worker_sources` and `worker_tests` under `worker/`, `worker_deploy` and
`worker_faults` ([Service kit](service-kit.md)); a call lists only what differs per app. (Mail Hero's `worker/test`
still lists its targets itself.) `worker_code` wraps `worker_package` (`tools/bazel/worker.bzl`): it links the workspace
packages the Worker's `package.json` names (as `:<kit>_types_link`) and puts them, with the common npm and proto inputs,
in every type check, the lint and the smoke test. A Worker's `tsconfig.json` extends the shared flags in
`tools/config/tsconfig.worker.json` and lists only what it includes; `worker_package` gives that base to the type checks
(as a `ts_config` dependency of `:worker_config`), the lint and `application_sources`, so every action that reads the
Worker's `tsconfig.json` also has the file it extends. `.github/scripts/test_tsconfig_strictness.py` holds every
tsconfig (with what it extends) to the compiler options both bases turn on (`strict`, `noUncheckedIndexedAccess`,
`noFallthroughCasesInSwitch`, unused names, `verbatimModuleSyntax`, `isolatedModules`, `erasableSyntaxOnly`);
`tsconfig_strictness_baseline.json` holds the gaps of older projects (none now) and only shrinks.

Every rule that a machine checks is registered in `tools/rules/rules.toml`: an id, the files that define it, the
checks that enforce it, the ledgers that freeze findings older than the rule and the fix. A check names its rule
(`rule SIZE`), so a failure leads to the entry, and `AGENTS.md` cites each rule as `[规则 ID]` instead of restating
it. `.github/scripts/test_rules_registry.py` keeps the registry true: the checks exist and name their rules, every
`*_baseline.json` and `eslint-suppressions.json` belongs to a rule, and the citations and the entries match. The
ledgers count findings per file (and rule): only a rise fails, so two branches that each fix something merge into a
green main. Their writers (`--write-baseline`, `ESLINT_SUPPRESSIONS=prune`) only lower counts and drop entries, never
raise or add one (`CSS_CHECK=baseline` still writes today's counts whole); freezing every current finding
(`ESLINT_SUPPRESSIONS=all`, `--write-baseline --all` for Ruff) is only for opening a rule.

Every `eslint.config.js` calls a preset of `tools/config/eslint.mjs` (`worker` for Workers, packages and typed tools,
`web` for browser UIs, `scripts` for deploy scripts and owner tools outside every tsconfig) with its own directory and, at most, a few app-specific rule objects. `eslint_test`
(`tools/bazel/lint/defs.bzl`) puts `//tools/config:eslint_preset` and the packages it imports from the root
`package.json` in every lint's inputs, so a rule added to a preset reaches every app's lint without BUILD edits.
All three presets fail on a disable comment that no longer suppresses anything, and the lint fails on any warning. `web`
adds React's rules of hooks with the React Compiler's checks and jsx-a11y's recommended rules (both only look at
components, hooks and JSX). They hold code to the same size ceilings: complexity 20, nesting depth 4, 1,000
lines per file, 120 lines per function and 5 parameters (test files may run long functions and nest callbacks);
Ruff's shared config holds Python to complexity 20, 80 statements per function and 5 positional parameters. Code that
predates the ceilings keeps its findings frozen in the ledgers below. A shared package lints with one
`package_lint(deps = [...])` call (the deps of its `:types`), which runs the root's ESLint over its `src`, `test` and root
`*.ts` and joins the package's `:check`; a scripts directory (`<app>/deploy`, `<app>/tools`, `tools/<name>`) lints
with one `scripts_lint()` call over its scripts and plain subdirectories. `.github/scripts/test_lint_coverage.py` fails when TypeScript or JavaScript sits
outside every `eslint.config.js` in a directory that `lint_coverage_baseline.json` does not list; the list only shrinks
(`--write-baseline` drops directories that are linted now and never adds one).
A package whose code predates a rule keeps the old findings in its `eslint-suppressions.json` (ESLint's bulk
suppressions, counted per file and rule): a count that rises fails, one that falls passes.
`ESLINT_SUPPRESSIONS=prune bazel run //<package>:lint` lowers the counts after a fix; `ESLINT_SUPPRESSIONS=all` freezes
every current finding, only when a rule or a package is first turned on. Every lint runs the root's ESLint: an app's
`package.json` lists no ESLint package, `worker_package` and `web_package` take no `eslint`, and a config imports only
`tools/config/eslint.mjs` (which re-exports `tseslint` and `globals`); `test_lint_coverage.py` fails otherwise. Only
the website keeps its own ESLint, for Next.js's configuration. The private checkout's packages call the same
`eslint_test` with the same presets and Prettier options; they pass `source_root` (the checkout's directory here), so
`bazel run`'s `ESLINT_SUPPRESSIONS` and `PRETTIER` modes write into it.

Every lint test also checks its files' formatting: Prettier with the root `.prettierrc.yaml` (120 columns, single
quotes, trailing commas, tagged templates left alone) must leave each file unchanged, except what the root
`.prettierignore` names (files a generator checks byte for byte). `bazel run //:format` formats the repository's
TypeScript, JavaScript, CSS, Python and Go with the locked Prettier, Ruff and Go SDK formatter (`//:format_ts`,
`//:format_py` or `//:format_go` for one language; paths after `--` narrow it, `--check` only checks) and leaves alone what
`.prettierignore` or a `ruff.toml` excludes; `pnpm format` does the Prettier part with the root's
install; `PRETTIER=write bazel run //<package>:lint` formats one package. Regions a generator writes inside a
hand-written file carry `// prettier-ignore` (catalog.py emits it before each top-level statement, and the declaration
around a region inside a literal has it), so the generator's layout and Prettier never fight. `tools/new_app.py`
formats the app it writes with the locked Prettier under `bazel run //tools:new_app`, or with the root's installed one.
The website keeps its own `:format_test` and Prettier options.
Commits that only reformat (the Prettier, Ruff and CSS sweeps) are listed in `.git-blame-ignore-revs`, which GitHub's
blame view skips; `git config blame.ignoreRevsFile .git-blame-ignore-revs` makes local `git blame` skip them too.

CSS has one check for the whole repository, `//tools/css:check` (`tools/css/check.mjs`, over every CSS file outside the
website): the same Prettier layout, and stylelint's recommended rules plus the design system's, so a colour comes from
`@ziyixi/ui-tokens` (a hex value, a named colour or a colour function only in `packages/ui-tokens/src/tokens.css`),
no declaration is `!important` and no file asks for `prefers-color-scheme`. Older findings are frozen per file and rule
in `tools/css/stylelint_baseline.json`; only a rise fails. `pnpm format` or
`CSS_CHECK=format bazel run //tools/css:check` formats the files;
`CSS_CHECK=baseline bazel run //tools/css:check` rewrites the ledger with today's counts whole, so run it only after
a fix, with nothing new found.

Python has one style too: `tools/config/ruff.toml` (120 columns, a 3.13 target; the locked Ruff's own default rules plus
all of pycodestyle, pyflakes, isort, pyupgrade, bugbear, simplify, Ruff's own rules and the size ceilings). Every other
ruff configuration extends it (Newsletter keeps its own, stricter one) and none may drop a rule with `select`, `ignore`
or `extend-ignore` (a single finding takes a `# noqa: <code>` that says why); a `pyproject.toml` with `requires-python`
sets `target-version` itself, because Ruff would otherwise format for 3.14 (`except A, B:`). `.github/scripts/test_python_lint.py` (part of `//.github/scripts:audit_test`, with
the locked Ruff) checks every tracked Python file: `ruff format` must leave it unchanged, and `ruff check` counts per
file and rule must not rise above `python_lint_baseline.json`, where findings that predate the shared rules are frozen.
An app's `ruff_test` (`tools/bazel/python/tests.bzl`) judges its own files against the same counts (the private
checkout passes its own `baseline`, keyed by paths from its root). Its `format` test fails on a file Ruff would
reformat unless that baseline freezes the file's `format` count: only the private checkout's does, for code it may not
change yet.
`python3 .github/scripts/test_python_lint.py --write-baseline` records lower counts after a fix (it never raises a
count or adds one); `--write-baseline --all` freezes every current finding, only when a rule is first turned on.
Python is type-checked too: `.github/scripts/test_python_types.py` (`//.github/scripts:python_types_test`, with the
pinned mypy) runs mypy with `tools/config/mypy.ini` over every tracked Python file outside Newsletter (whose own
`mypy_test` is stricter).
Every function is annotated, except the test functions of `test_*.py` and `conftest.py`, and annotated bodies are
checked. Each file is checked from its import root (the nearest directory above it without `__init__.py`), with the
other roots of its top-level directory on `MYPYPATH`; third-party packages are left out (`--no-site-packages`), so the
answer is the same on every machine. Counts per file and error code may not rise above `python_types_baseline.json`.

Go has one style too (rule GO-STYLE): the locked Go SDK's formatter must leave every Go file unchanged, and
`go_sdk.nogo` in `MODULE.bazel` (`tools/bazel/go/nogo_config.json`) runs static analysis on every public and private
Go target as it compiles. `.github/scripts/test_go_lint.py` (in the same audit) checks the formatting with
`tools/bazel/go/goclean`, which also holds Go to the size ceilings (1,000 lines per file, 120 lines per non-test
function, complexity 20, 5 parameters), and fails a Go file that no `go_library`, `go_binary` or `go_test` in its
directory's `BUILD.bazel` declares, so nogo sees every file; the private checkout runs the same in `@private//ci:go_lint_test`.

Workflows, composite actions and shell scripts have their linters in the same audit
(`.github/scripts/test_workflow_lint.py`, with locked binaries: actionlint from the root `go.mod`'s tools, ShellCheck and
zizmor from the root `uv.lock`'s `lint` group). actionlint (`.github/actionlint.yaml`) checks every workflow and runs
ShellCheck on each `run:` script; ShellCheck also checks each shell `run:` step of `.github/actions/*` (with `${{ }}`
blanked) and every tracked `*.sh`. Any finding of either fails; a deliberate pattern carries
`# shellcheck disable=SCxxxx # why`. zizmor (`.github/zizmor.yml`, offline, pedantic) audits `.github` for security
problems; its older findings are frozen per file and audit in `workflow_lint_baseline.json`, and only a rise fails.

Each web UI also has a browser check, `ui_check()` (`tools/bazel/browser/defs.bzl`, spec
`tools/ui-check/ui.spec.mjs`): its built bundle with the synthetic API answers of its `ui_check.json`, every page at
1440 px and 390 px, with no serious axe violation, sideways scroll, error or unanswered request
(`tools/bazel/browser/README.md`). `open_check()` beside it holds a page that opens from the device to staying as it is.

A Vite web UI's root package (`<app>/web/BUILD.bazel`) is one `web_package` call (`tools/bazel/web.bzl`). It takes the
npm packages from the UI's `package.json` and the proto libraries from its sources (`web_sources`), so nothing is listed
twice, and reads `<app>/web/src`'s `application_sources_srcs`, `typecheck_project_srcs`, `lint_sources`, `check` and
`unit_tests`. Every build ends with the same check (`tools/bundle-size/finish-dist.mjs`): the size guard, no inline or
foreign script, and no address of another site unless the UI says `links_elsewhere`; an installed app names its service
worker, manifest and icons for it in `<app>/web/dist-rules.js`. Tasks' web root keeps its own shape
(browser tests, planning UI links). A UI's `tsconfig.json` may extend `tools/config/tsconfig.web.json` (plain Vite) or
`tsconfig.web-react.json` (React); `web_package` gives both to the type check (`:web_config`) and the lint.

Visibility follows the same ownership. Each app's packages default to `//<app>:__subpackages__`; a target that other
packages need grants exactly those (`//packages:__subpackages__`, `//<app>:__subpackages__`, `:__pkg__`).
`//visibility:public` is kept for labels the private repository names (a `package_group` cannot name another
repository) and for targets every package uses. `.github/scripts/test_visibility.py` counts the public grants of
each owner's BUILD and `.bzl` files against the ceilings in `.github/scripts/visibility_baseline.json` and fails when a
count rises: a new public grant raises its owner's ceiling by hand, with its reason in the PR. A narrowed one passes;
`--write-baseline` lowers the ceiling to keep the gain (it never raises one). Only rises fail, so two branches that
each narrow the same owner still merge into a green main.

Cross-package JS inputs use owning libraries or `copied_source_files`; the latter retains declaration files as data.
Compiler configs use owning `ts_config` providers. Public test aggregates use native `test_suite` targets. Every audit
group comes from the `source_audit_files` macro in `tools/bazel/audit/audit_files.bzl` (Website packages reach it
through `website/sources.bzl`): `source_audit_files` is the package's raw sources without Markdown and names child
audits across package boundaries explicitly, and its companion `doc_audit_files` is the package's Markdown plus the
children's. The root's `AUDIT_ROOTS` builds both `//:repository_audit_files` (the whole-repository audits) and
`//:repository_doc_files` (`docs_test` only), so a documentation edit does not reselect the whole-repository audits.
Target Determinator also reselects every target of a rule whose `.bzl` file, or a file it loads, changed. The Website
release depends on rules in `website/bazel.bzl`, so an edit to that file publishes the Website; its source and audit
groups are in `website/sources.bzl`, which may change without a release. `tools/bazel/audit/sources.bzl` still holds an
older `source_audit_files` that emits no `doc_audit_files`; `test_audit_sources` refuses a BUILD file that loads it.
`.github/scripts/test_*.py` runs in three targets, split by what a module reads, so that a change selects only the
checks it can alter: `//.github/scripts:ci_test` the modules that read only `.github`, `tools`, `config` and the root's
files (`CI_TESTS` in the BUILD), `python_types_test` mypy over the packages' Python (`//:repository_python_files`, from
the macro's third group `python_audit_files`), and `audit_test` everything else, on every source. A new module joins
`audit_test`. In `ci_test` a case that lists the repository, or a directory its manifest leaves out, fails instead of
passing on what is missing. `audit_test` and `ci_test` each run as four shards on the runner's cores (`shard_count`):
`bazel_test.py` deals each class's cases across the shards from an offset the class name fixes, and every shard stages
the sources itself. A `unittest_test` with `shard_count` is dealt the same way by `tools/bazel/python/unittest_main.py`
(a shard with no case fails), as `//packages/research-datasets/tests:reader_test` is over three shards. A test that runs
too close to its timeout or holds up the branch runs is split this way, never given a longer timeout; look first for
work its cases repeat.

The repository audits follow each Worker's checked child packages and app-local plugins, including a second
Worker's plugins declared at the app root. A BUILD file that names a local package must see its BUILD file in
the staged audit inputs. Keep the parent audit group connected when adding a subpackage.

## Review checks

The [registry](../tools/rules/rules.toml) owns the repair commands. ESLint suppression pruning and
`--write-baseline` can only reduce recorded debt. Use `ESLINT_SUPPRESSIONS=all` and Ruff's
`--write-baseline --all` only to record existing findings for a new rule or package. After a fix, record the lower
ceiling without adding findings. Use `CSS_CHECK=baseline` only once all new issues are gone because it rewrites
the entire ledger.

Keep shared settings in `tools/config/`. A TypeScript project sets only its own includes and excludes on top
of the base config. Applications import the worker, web or scripts preset from `tools/config/eslint.mjs`.
Add a rule shared by two applications to the preset. Install ESLint and its plugins at the root except for the
website. Use `package_lint` for shared packages and `scripts_lint` for deployment scripts and tools. A pending
request's Promise can stop resolving when its client disconnects. Cache resolved values only. Explain any
exemption that has no request I/O.

The two repositories share the same Ruff configuration via a byte-checked private copy. Keep Newsletter's stricter
settings and mypy check. A pyproject with `requires-python` sets its own `target-version` to avoid formatting
for a newer interpreter. For an intentional exception use a narrow `# noqa: <code>` with its reason.
Use `# shellcheck disable=SCxxxx # reason` directly above an intentional shell exception. Check permissions
individually in review. The private checks run real shell steps on GNU and BSD systems.

Document the schedule, purpose and watcher of every workflow in `config/github-workflows.toml`. Home uses it to
detect missed, disabled and failed runs. Keep the workflow inventory current with its generator. Each UI registers
all pages in the synthetic browser checks. Add missing controls to the shared kit. Reject local copies of existing
buttons, menus and overlays in review.

## Setup and dependencies

Install Bazelisk, or put the official Bazel version from `.bazelversion` on `PATH`. Bazelisk uses that version file.
The repository imports third-party dependencies rather than vendoring their source:

- Node versions live in the root pnpm catalog and `pnpm-lock.yaml`.
- Python versions live in the root uv workspace and `uv.lock`.
- Go packages share the root `go.mod` and `go.sum`; the Go SDK is pinned in `MODULE.bazel`.
- Bazel/rules/toolchain versions live in `.bazelversion`, `MODULE.bazel` and `MODULE.bazel.lock`.
- Downloaded executables, browsers, runtime archives and OCI bases have fixed checksums/digests.

Ordinary commands use `--lockfile_mode=error`; they do not update dependency resolution. Upgrade a declaration and its
existing lock together. Rule upgrades explicitly refresh the module lock with
`bazel mod deps --lockfile_mode=update`. There is no paid remote execution service or extra dependency mirror.

Each checkout and worktree gets its own output base. Downloads (the repository and repository contents caches) are
already shared across them; on macOS `.bazelrc` also shares one disk cache, `~/Library/Caches/bazel-disk-cache`
(trimmed to 40 GB), so a new worktree reuses actions another one already ran. A Mac cannot reuse CI's Linux results,
and no shared cache changes that: an action's key holds its output paths (`darwin_arm64-fastbuild` against
`k8-fastbuild`) and the platform's own Node, Python and other tool binaries. Keep a working checkout on a local disk,
not in a synced folder such as Google Drive, and keep its output base out of `/tmp`, which macOS clears.
When disk space is limited, test one package at a time with `bazel test //<app>:check`.
Save any needed logs before reclaiming this checkout's build outputs with `bazel clean`.

Node is 26.15.1 and Python 3.14.11. Actions installs exactly that Node from `.node-version`, and OpenTofu from
`.opentofu-version`; a toolchain test keeps both equal to `MODULE.bazel`. Python uses the pinned standalone archive, not a developer virtualenv. Package installation is separate from Bazel execution;
checks do not depend on a local `node_modules` or `.venv`.

## Private submodule

The private repository `ziyixi/todofy-private` is pinned at `private/` by a Git submodule. Root `MODULE.bazel`
declares `@private` through native `local_repository(path = "private")`; `.bazelignore` keeps that directory out of
the public `//...` graph. Public targets work without initializing the submodule.

Root toolchains and dependency manifests/locks remain authoritative. The private repository has `REPO.bazel` and
per-directory `BUILD.bazel` files, with no separate `MODULE.bazel` or dependency locks. Run its targets from the
parent repository:

```sh
git submodule update --init private
bazel build @private//:private
bazel test @private//:check
```

Private proto packages use the public code-generation rules with explicit package selection and the shared wire
runtime. Private JavaScript builds link the root's `tools/bazel/js-deps` importer; private Python dependencies are
resolved in the root lock. No application source is copied into the public repository.

Push a private commit before updating the parent's gitlink to it, so every recorded revision can be checked out. Once the
parent change has merged, Settings moves the private `main` to the pinned commit; production jobs refuse one that is not
on that `main`. [CI/CD](ci-cd.md#a-private-change) describes the steps, and
[Private checks](ci-cd.md#private-checks) the separate check and cache boundary.

## Targets

| Target | Result |
| --- | --- |
| `//tasks`, `//mailsort`, other Worker app roots | Compiled Worker, assets and deployment inputs in a release archive |
| `//newsletter`, `//platform`, `//codex-gateway`, `//kv-store`, `//books-convert` | Independent Linux OCI image archives |
| `//recall:recall` | Recall Worker/owner UI archive |
| `//recall:extension_artifact` | Chrome and Orion builds and their ZIPs |
| `//website` | Static export from an explicitly supplied prepared-content repository |
| `//platform:bootstrap_bundle` | Fixed-source VPS installation bundle using published image digests |
| `//proto:materialized` | Existing generated TS/Python development files, from Bazel providers |
| `//proto:materialize`, `//:format`, `//tools:new_app`, `//.github/scripts:doc_links` | Developer tools for `bazel run` on the locked toolchains: copy `//proto:materialized` into the source tree, format, scaffold an app, check the living Markdown |
| `<app>:check` | Application check closure |
| `<app>:config` | Static configuration; no provider writes |
| `<app>:release` | Actual artifact plus its publication inputs, for CI selection |
| `//tools/cloud-release:worker_recipe` | The shared Worker release recipe; Worker releases name it by tag, never as a dependency |

Build images for the VPS with `--platforms=//tools/bazel/images:linux_amd64`. Actions stamps Worker archives with the
checked source's code tree (`git rev-parse 'HEAD^{tree}'`), so commits with one tree build one archive and `main` can
publish the archives a green branch run of its tree built ([CI/CD](ci-cd.md#checked-artifacts)); the deploy still
injects `main`'s own SHA as `BUILD_SHA`. Images and the Recall extension are stamped with the checked source SHA, so
only a run of the same commit can supply them. Ordinary local builds remain unstamped. Website publication supplies its validated snapshot;
the default unconfigured input deliberately fails when someone tries to build a production site without content.

Libraries follow actual imports. Existing circular imports stay together. Test files declare their source closure,
fixtures, config and tools; whole-Worker runtime tests depend on the whole Worker they execute, and their harnesses
share the bundle, log, migration and Status helpers of `tools/worker-test` (`worker_tests` adds it), whose
synthetic Access issuer the unit suites list as data too; the apps' deploy wrapper and committed-config tests share the
cases of `//tools/cloud-config/tests:app_cases` the same way. Tests keep their original assertions and limits. Package-scoped proto providers preserve the wire profile and frozen contract bytes;
raw developer materialization and Python wheels consume those providers rather than running another generator.

## CI and caches

[CI/CD](ci-cd.md) describes publication. Changes discovers public check facades and compares native Bazel graphs with
fixed Target Determinator. Work is grouped into a small execution matrix. There is no handwritten file-to-app map.

Release facades are tagged `release:<kind>:<app>`. A shared release recipe is a filegroup tagged `recipe:<kind>` that
no release facade depends on; each Worker release names the Worker recipe with `recipe-user:worker`, and exactly one,
Newsletter console, also carries `recipe-canary:worker`. None of those tags contains `release:`, so
`attr(tags, "release:", //...)` still lists only release facades. A recipe change selects the recipe instead of every
Worker; [CI/CD](ci-cd.md#what-runs) says what then releases.

Bazel caches reusable test/build actions; CPU and live integration checks execute as required. Source identities are
terminal inputs. Actions keeps repository/action caches by platform and execution group. Release jobs, and the
jobs that build the archives and images they publish, restore only main's exact repository cache entry, with the
repository contents cache off, never an action cache, a package store or a prefix match. Native browser tests use
declared browser archives and synthetic loopback fixtures, not the owner's installed browser or profile.

Docker remains a host prerequisite. The [AppArmor compile check](../platform/apparmor/README.md) uses a pinned
parser and policy includes. Provider credentials, deployment locks, infrastructure apply, production verification and repair remain
Actions/operator operations. A successful build does not prove a live rollout.

[HANDOFF](../HANDOFF.md) says where current work is: the open pull requests, and one `handoff/<slug>.md` for each thing
that stays open after a merge, checked by `//handoff:check`.
