# Storage and Personal MCP Worker roots on the macro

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
- `docs/bazel.md` lists the test targets the macro reads.

## Evidence

- `bazel query --output=build` of `//storage/...` and `//personal-mcp/...`: besides the renamed links, rules only gain
  inputs (Storage's runtime type check sees its wire types, test support and the root workers types; its lint sees the
  same inputs as the other Workers; Personal MCP's lint sees its test support).
- Personal MCP's Worker archive has the same sha256. Storage's bundle differs only in the two renamed link directories
  in its source-path comments (index.js and its map equal after replacing those names), so Storage re-releases with
  the same code.
- Local: lint, type checks, unit and runtime tests of both Workers.

## Next

- Tasks and Model Router roots (their own target names), then the Worker test packages' common targets.
