# One useMutation for every web UI

Branch: claude/project-thread-9jpxbr
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- New workspace package `packages/query-kit` (`@ziyixi/query-kit`): `useMutation` with TanStack's signature whose
  mutations always run the latest committed render's options (TanStack applies them in a passive effect, so a
  `mutate()` between a commit and that effect ran the previous render's closure). The hook moved here from the private
  web UI, where it fixed a flaky test and a real stale-request bug (rule SHARED-CODE: a second user moves code to
  `packages/`). Its test renders outside `act()` and fails against TanStack's own hook.
- Home, Todofy and Model Router web import `useMutation` from the package (5 files). TanStack Query is the package's
  own dependency at the catalog version, so it is the same store copy the apps use; each app's Vite config also
  dedupes `@tanstack/react-query`, so the bundle holds one QueryClient context.
- `.github/scripts/visibility_baseline.json`: `packages/query-kit` ceiling 2 (`:pkg`, which the private repository
  links, and `:check`, like every package).

## Remaining

- The private web UI switches to the package (private pull request, after this one is on `main`).
- Then a parent pull request pins it and adds the ban on TanStack's own `useMutation` to the `web` lint preset
  (`tools/config/eslint.mjs`), with the package's own module the only exception. Adding the ban here would fail the
  private UI's lint until its switch lands.

## Merge order

This pull request first; it moves no gitlink.

## Evidence

- `bazel test //packages/query-kit:check`: lint, type check and both tests pass; with `index.ts` re-exporting TanStack's
  hook both tests fail (`expected [ 'a then a' ] to deeply equal [ 'b then b' ]`).
- `bazel test //dashboard/web/... //todofy/web/... //model-router/web/...` (59 tests, including lint and type
  checks) and the three `ui_check` browser checks pass locally.
