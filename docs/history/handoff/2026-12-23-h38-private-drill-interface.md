# Export rebuild drill macro and testing interface for private apps

Branch: agy/h38-private-drill-interface
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Summary

- Extracted the `rebuild_drill` Bazel macro in `tools/rebuild-drill/defs.bzl`, added `:account` and `:vitest_config`
  with visibility limited to `@private//rebuild:__pkg__`, and exported `@ziyixi/service-test/rebuild-drill` via
  `tools/rebuild-drill/testing/index.ts`.
- Updated `tools/rebuild-drill/src/drill.test.ts` to load app modules from `REBUILD_APPS`, keep `storage` first in
  launch order, preserve `REBUILD_WORKERS` filtering, and run optional `arrive` hooks before connecting Dropbox.
- Verified with `bazel run //:format -- --check`, `bazel test --nocache_test_results //tools/rebuild-drill:check`,
  `//handoff:check`, and `//.github/scripts:audit_test`.
