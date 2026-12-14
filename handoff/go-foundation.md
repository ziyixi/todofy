# Go foundation rules, wire JSON codec, shared packages and static base

Branch: wave1a-go-foundation
Status: ready-to-merge
Updated: 2026-12-14

## Done
- Registered `[规则 GO-STYLE]` (`gofmt` zero-diff check + `go_sdk.nogo` over `//:__subpackages__` and `@private//:__subpackages__`), extended `[规则 SIZE]` (Go AST checker: file <= 1000 code lines, non-test function <= 120 code lines, cyclomatic complexity <= 20, positional parameters <= 5), extended `[规则 LINT-COVERAGE]` (every tracked `.go` file declared in its directory `BUILD.bazel`) and updated `[规则 SHARED-CODE]` (intra-language sharing + cross-language shared JSON test vectors) in `tools/rules/rules.toml`, `AGENTS.md`, `tools/format.py`, `BUILD.bazel`, `MODULE.bazel`, and `.github/scripts/`.
- Added `tools/bazel/go/` (`nogo`, `goclean` format + AST size binary, `sqlite_smoke` pure-Go `modernc.org/sqlite` FTS5 + `VACUUM INTO` test) and pinned `gcr.io/distroless/static-debian12:nonroot` (`linux/amd64`) in `MODULE.bazel`.
- Added `go_proto_library` targets for `common/wire/v1`, `prototest/v1`, `kvstore/v1`, and `storage/objects/v1`, and implemented `proto/go/wirejson` (`protoreflect` + streaming `encoding/json.Decoder` rejecting duplicate keys + fail-closed `KeyOrders` handle for `keep_order` maps).
- Implemented pure-stdlib `packages/go-access` and `packages/go-jobkit` (including `.storage-cleanup/<id>.json` rolling retention helper) sharing JSON test vectors (`packages/py-access/testdata/access-cases.json`, `packages/py-jobkit/testdata/jobkit-cases.json`) with `packages/py-access` and `packages/py-jobkit`.

## Remaining
- Wait for branch `CI gate` on `wave1a-go-foundation` to pass on Linux.
- Archive this handoff file to `docs/history/handoff/2026-12-14-go-foundation.md` in the final commit before squash merge.
- Follow-up private PR to run `@personal_cloud//tools/bazel/go/goclean:go_check` inside `@private//ci:check`.

## Merge order
1. Squash-merge `wave1a-go-foundation` into `main` once branch `CI gate` is green.
2. Wait for same-SHA `CI and deploy` and `Personal cloud reconcile`.

## Evidence
- Cold compile without remote cache (`bazel test //tools/bazel/go:check //proto/tools/api-linter/googleapis:googleapis_test @private//ci-smoke:check`): 47.3s total for 488 actions (GoStdlib + `nogo` + `modernc.org/sqlite/lib` 4s); `sqlite_smoke_test` passed FTS5 `unicode61` + `bm25` + `VACUUM INTO` in 0.3s with `pure = "on"`.
- `bazel build @distroless_static_linux_amd64//:all` succeeded in 2.4s; `bazel build --lockfile_mode=error //tools/bazel/go/sqlite_smoke:sqlite_smoke_test @distroless_static_linux_amd64//:all` passed.
- `bazel test //proto/go/wirejson:check` passed all 138 cases of `proto/testdata/wire-profile-cases.json`, fail-closed `keep_order`, duplicate JSON key rejection, and `kvstore.v1` / `storage.objects.v1` roundtrips in 0.2s.
- `bazel test //packages/py-access:check //packages/go-access:check //packages/py-jobkit:check //packages/go-jobkit:check //proto:check //tools/bazel/test:all //handoff:check //.github/scripts:docs_test` all passed locally; `python3 private/ci/handoff_privacy.py --public-root .` reported 0 findings.

## After release
- Confirm same-SHA `CI and deploy` and `Personal cloud reconcile` (`Require resolved infrastructure drift`) pass on `main`.
