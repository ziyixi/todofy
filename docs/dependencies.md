# Workspace dependencies

Applications select their own dependencies. Common versions and resolution live at the repository root; Bazel
imports those locks for builds and tests. Third-party source is downloaded with integrity checks, not vendored.

| Ecosystem | Version declaration | Lock |
| --- | --- | --- |
| Node | Root pnpm catalog, Node 26.15.1 (`MODULE.bazel`, mirrored in `.node-version` for Actions), pnpm 12.30.1 | `pnpm-lock.yaml` |
| Python | Root uv workspace/constraints, Python 3.14.11 | `uv.lock` |
| Go | Root `go.mod`, Go 1.27.5 in `MODULE.bazel` | Root `go.sum` |
| Bazel and rules | `.bazelversion`, `MODULE.bazel` | `MODULE.bazel.lock` |

Node members use `catalog:` for external packages and `workspace:*` for shared repository packages. Python members
declare only the dependencies/extras they need. Do not add member lock files. The VPS executor alone owns the subscribed Codex runtime.

TypeScript is two catalog entries. `@typescript/native` is TypeScript 7, the native compiler: its `tsc` runs every type
check, through `typescript.deps` in `MODULE.bazel` (kept equal by `//tools/bazel/test:toolchain_versions_test`) and in
the website's own check. `typescript` is an npm alias to `@typescript/typescript6`, the TypeScript 6.0 API, because
typescript-eslint's typed rules and Next.js load that API. TypeScript 7.1 ships an API of its own, which typescript-eslint
reads only behind an experimental option; once both support it, drop the alias. `aspect_rules_ts` 3.10.1 knows TypeScript
up to 7.0.2: the patch beside its `single_version_override` in `MODULE.bazel` adds the pinned version, and goes with the
first rules_ts release that has it.

The `eslint-plugin-…>eslint` lines under `overrides` in `pnpm-workspace.yaml` are the only place a locked package may
sit outside the peer range its plugin declares, with the reason beside them: the ESLint plugins whose releases still
stop at ESLint 9. An upgrade that makes a line unnecessary removes it. An override names a package or `parent>package`,
each with a version range at most: Renovate reads no other form and then stops for the whole repository, without a word
here (`test_dependency_workspaces` refuses pnpm's `:peer` for that reason).

The installable `packages/research-datasets` library supports notebook consumers on Python 3.11 and later.
Its package metadata declares minimum compatible dependency versions; repository builds and tests still use
Python 3.14 and the root constraints/lock. Other workspace members retain their Python 3.14 requirement.

The root dependency group `notebook` is the private notebooks' training environment. A hosted notebook run uses none
of the host's preinstalled packages: it installs exactly these locked wheels, hash-checked, on the CPython build that
`MODULE.bazel` pins, and the private tests check the same versions on Bazel's Python. So a Python upgrade here is
also the notebooks' upgrade; nothing is held back for the host image. JAX's `tpu` extra keeps `jax`, `jaxlib` and
`libtpu` together.

Go packages share the root module `github.com/ziyixi/todofy`. Each package's BUILD declares its libraries, binaries
and tests; the root Bazel module imports the shared dependency manifest with `go_deps.from_file`.

## Build and check

With Bazelisk or the pinned Bazel binary on `PATH`:

```sh
bazel build //tasks
bazel test //tasks:check
bazel test //newsletter:check
bazel test //proto:check
```

These commands use declared toolchains and dependencies. A local Node install, Python virtualenv or browser profile
is not required for the builds/tests. The [Bazel guide](bazel.md) lists release targets and CI execution groups.

For raw-source development tools that need `node_modules` or an editable Python environment, installation still uses
the authoritative workspace locks:

```sh
pnpm install --frozen-lockfile
uv sync --locked --all-packages --all-extras
node proto/tools/ensure.mjs
```

The last command only materializes the existing Bazel-generated development files. Python's build backend consumes
the same providers; it does not run a second Buf/protoc generation chain. Production artifacts consume generated
providers directly. Release-tool installation disables lifecycle scripts and does not rebuild an application.

## Upgrade a dependency

Upgrades normally arrive by themselves: Renovate opens and merges the routine ones and a weekly scheduled run does
the rest ([Dependency upgrades](dependency-upgrades.md)). By hand, the steps are these.

For Node, edit the catalog and update `pnpm-lock.yaml` with pnpm. For Python, edit the root constraint and run
`uv lock`. Review the lock diff and run the affected Bazel checks. Keep member dependency lists accurate rather than
installing everything into every application.

For Go, update the root `go.mod` and `go.sum` together and run the affected Bazel targets. The API linter also
requires its compiled Google API annotations to match `proto/buf.lock`, checked by `bazel test //proto:api_lint_test`.

For Bazel/rule upgrades, update the explicit pin, refresh with `bazel mod deps --lockfile_mode=update`, and commit the
module lock. Ordinary builds use `--lockfile_mode=error`. Browser/runtime executable downloads and OCI bases retain
explicit checksums/digests.

CI follows native dependency edges through these imported packages. It does not maintain a second manual version or
file-to-application map. Each production image is checked and published independently; runtime identity comes from
its release receipt and observed workload, not from a lock file alone.

## Audit locked dependencies

The daily [Dependency audit](../.github/workflows/dependency-audit.yml) runs the OSV-Scanner release that
`tools/dependency-audit/audit.py` pins by version and SHA-256 over `pnpm-lock.yaml`, `uv.lock` and `go.mod` (the
scanner reads Go's module versions from `go.mod`; `go.sum` only checks their hashes). `known.json` holds hashed keys of
the recorded findings; a finding outside it fails the run with `DEPENDENCY_AUDIT_NEW_FINDINGS new=<n>`, and
the public log names no package, version or advisory. To see them, on your own machine:

```sh
python3 tools/dependency-audit/audit.py install --into /tmp/osv-scanner
python3 tools/dependency-audit/audit.py scan --scanner /tmp/osv-scanner --show
```

Upgrade the dependency where a fixed version exists. Record a finding with `--write-baseline` only once it has been
looked at and cannot be upgraded yet; rewrite the baseline after upgrades too, so keys of fixed findings leave it.
