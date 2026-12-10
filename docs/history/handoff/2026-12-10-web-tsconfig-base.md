# Two TypeScript bases for the web UIs

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- `tools/config/tsconfig.web.json` holds the flags the plain Vite UIs repeated word for word (Links, Mailsort, Recall,
  Watch); `tools/config/tsconfig.web-react.json` extends it with React's JSX, `exactOptionalPropertyTypes: false` and
  Testing Library's matchers (Home, Fleet, Newsletter console). Each UI's `tsconfig.json` extends one and keeps only its
  `include`.
- `tools/bazel/web.bzl`: the type check extends `:web_config` (a `ts_config` of the UI's `tsconfig.json` that depends on
  both bases); the lint gets `//tools/config:web_tsconfig_files`. The bundle reads no tsconfig, so no bundle changes.
- Tasks', Mail Hero's, Model Router's and Todofy's web UIs keep their own flags (they differ).

## Next

Carried by the next branch's own handoff:

- The workspace packages' tsconfigs, then eslint and vitest bases.

## Merge order and checks

- After the Worker tsconfig base PR. The web roots re-check; apps whose web root loads web.bzl may re-release with
  unchanged bundles.
