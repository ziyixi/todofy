# BUILD macros for owner-app Workers

Branch: claude/project-thread-b2kqyz
Status: merged
Archived: 2026-12-10

## Done

- `tools/bazel/worker.bzl` `worker_package`: the root package of an owner-app Worker (`<app>/worker`) in one call.
  It links the workspace packages the app imports (`kits`) and puts them, with the common npm and proto inputs, in
  every type check, the lint and the smoke test; the call lists only the app's proto libraries, its own extra inputs,
  its smoke test and the `web_limits_types` declarations where the web app imports them.
- Mailsort, Watch, Recall and Links use it (each root BUILD about 340 lines down to about 40).
- `test_composite_actions` checks the smoke test's web bundle and workerd tag in the macro.

## Evidence

- `bazel query --output=build` of `//mailsort/... //watch/... //recall/... //links/...` before and after: the same
  2,411 rules with the same attributes (label lists compared as sets; only the order inside some lists differs).
- The four Worker archives (`//mailsort:mailsort`, `//watch:watch`, `//recall:worker_artifact`, `//links:links`) have
  the same sha256 on `main` and on this branch.

## Next

- Each carried by its own branch handoff: the other Worker root packages (Home, Personal MCP, Newsletter console,
  Fleet, Storage; Tasks and Model Router have a different shape), then the test packages (`worker_tests`), then the
  web packages.
