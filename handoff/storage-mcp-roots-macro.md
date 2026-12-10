# Storage and Personal MCP Worker roots and the web roots on macros

Branch: claude/project-thread-b2kqyz
Status: in-progress
Updated: 2026-12-10

## Done

- `worker_package` (`tools/bazel/worker.bzl`) gains `types_srcs` (extra sources of the unit type check),
  `runtime_types` (False when the Worker's tsconfig already includes test/runtime, so there is no separate runtime
  type check) and `resolve_json_module` (the type checks must match the tsconfig).
- Storage's root uses it; its UI links take the conventional names `:ui_shell_types_link` and `:ui_tokens_types_link`,
  and its test package gains the conventional `test_support`, `lint_data`, `unit_tests` and `runtime_tests`.
- Personal MCP's root uses it (`runtime_types = False`, `resolve_json_module = False`); its test package names
  `test_support` (the runtime helpers) and an empty `lint_data`.
- `web_package` (`tools/bazel/web.bzl`) declares a Vite web root: the proto link, the bundle, the type check, the lint,
  the suites and the audit files. Home, Fleet, Links, Mail Hero, Mailsort, Model Router, Newsletter console, Recall,
  Todofy and Watch use it (about 200 lines each before, 30–70 now). Tasks' web root keeps its own shape.
- `docs/bazel.md` lists the targets both macros read.

## Evidence

- `bazel query --output=build` of `//storage/...` and `//personal-mcp/...`: besides the renamed links, rules only gain
  inputs (Storage's runtime type check sees its wire types, test support and the root workers types; its lint sees the
  same inputs as the other Workers; Personal MCP's lint sees its test support).
- Personal MCP's Worker archive has the same sha256. Storage's bundle differs only in the two renamed link directories
  in its source-path comments (index.js and its map equal after replacing those names), so Storage re-releases with
  the same code.
- Web roots: `bazel query --output=build` of the ten packages is equal as sets (rule attributes list the same labels;
  only their order changed), except a new `source_index_html` in four packages. Every bundle action was a cache hit
  when the old BUILD files were restored, and the 37 files of the ten bundles have the same sha256.
- Local: lint, type checks, unit and runtime tests of both Workers; lint and type checks of the ten web roots.

## Next

- Tasks and Model Router Worker roots and Tasks' web root (their own target names), then the Worker test packages'
  common targets.
