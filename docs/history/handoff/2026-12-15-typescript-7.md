# TypeScript 7 for every type check

Branch: claude/project-thread-3vkni4
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- Dashboard major "typescript to v7": `typescript.deps` in `MODULE.bazel` 6.0.3 → 7.0.2 (rules_ts 3.10.1 already
  carries 7.0.2's native package integrities), so every `ts_project` type check runs the native compiler.
- TypeScript 7.0 ships no compiler API (7.1 brings a new one), and typescript-eslint's typed rules and Next.js load
  that API. The catalog follows the release notes' side-by-side layout: `@typescript/native` is
  `npm:typescript@7.0.2` (root and website), and `typescript` is `npm:@typescript/typescript6@6.0.2`, the 6.0 API.
- `pnpm-workspace.yaml` allows typescript-estree's optional `@typescript/native` peer at 7.0.2: that peer is only its
  experimental tsgo backend (7.1 and later), which the lint presets do not enable.
- The website's type check runs TypeScript 7's `tsc` (the package exports no bin path, so the script finds it beside
  `package.json`); `next typegen` and the Next.js build keep the 6.0 API.
- `toolchain_versions_test` compares `MODULE.bazel` with the catalog's `@typescript/native`; the workspace test
  accepts an npm alias to an exact version; Renovate's TypeScript group also takes `@typescript/typescript6`.
- Docs: [Workspace dependencies](../../dependencies.md) explains the two entries and when to drop the alias;
  [Dependency upgrades](../../dependency-upgrades.md) table row and coupled-upgrade note.

## Evidence

- Local Bazel, 4 CPUs: all 81 public type-check targets and the 4 private ones pass on 7.0.2 without source changes;
  all 79 public and 7 private lint tests pass on the 6.0 API alias; `//website:empty_site` builds.
- Same 70 type-check actions, summed action time: 317.5 s on 6.0.3 → 80.4 s on 7.0.2 (3.9× faster; the largest,
  a web console, 21.2 s → 2.5 s).

## After release

- Nothing to watch in production: `tsc` and the lint run only in checks; bundles are built by esbuild and Vite.
