# More Worker root packages on the macro

Branch: claude/project-thread-b2kqyz
Status: in-progress
Updated: 2026-12-10

## Done

- `worker_package` (`tools/bazel/worker.bzl`): `protos` is now the whole proto list (`WORKER_PROTOS + [...]` for
  the apps that use the common set); `types_npm` carries npm packages only the unit type check and the lint read
  (`smol-toml` was fixed before); `types_data` and `checks` cover the unit type check's extra data and tests a BUILD
  declares itself.
- Newsletter console, Fleet and Home use it (Home's fixture list was written out three times; it is now one `deps`).
  Fleet's and Home's `web_declarations`, Home's `bundle_node` and `catalog_inputs` stay in their BUILD files.

## Evidence

- `bazel query --output=build`: Mailsort, Watch, Recall and Links unchanged (2,411 rules); Newsletter console the same;
  Fleet and Home gain inputs only (Fleet's runtime type check and lint now see the same fixtures, `deploy:vars`,
  `application_sources` and `test_support` as the other Workers; Home's runtime type check sees its backup-copy
  link).
- The Worker archives of Newsletter console, Fleet and Home have the same sha256 before and after.
- Local: lint and type checks of the converted Workers, `//.github/scripts:check`, `//handoff:check`.

## Next

- Storage, Personal MCP, Tasks and Model Router roots (they lack some conventional test targets), then the test and
  web packages.
