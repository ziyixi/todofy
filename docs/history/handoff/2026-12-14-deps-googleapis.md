# api-linter 2.4.1 with the googleapis pins it needs

Branch: claude/deps-googleapis-2026-12-14
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Weekly dependency run: Renovate's Go minor/patch pull request moved only `github.com/googleapis/api-linter/v2`
  to v2.4.1 and could not write `go.sum`, because v2.4.1 needs newer `google.golang.org/genproto` (and
  `cloud.google.com/go/longrunning`), which the runbook couples to `proto/buf.lock`.
- Root `go.mod`/`go.sum` (`go get`, not `go mod tidy`, which cannot see the Bazel-generated proto packages):
  api-linter v2.4.1, genproto and genproto/googleapis/api 20261214173527-5f09e1c32006, longrunning v1.5.0;
  grpc, genproto/googleapis/rpc and doublestar follow as indirect requirements.
- `proto/buf.lock`: googleapis commit 8ac61b9e502343289c8c42b17aa5b245 (`buf dep update`, buf 1.73.0). Of the
  googleapis files the module imports only `google/api/field_behavior.proto` changed (its extension drops
  `packed = false`); `googleapis-check` on `buf build`'s image reports the compiled copy equal for all 7 files.
- `proto/bazel/repositories.bzl` pins that commit's archive (SHA-256 c92ebdf6…, stable across downloads); its
  imported files equal `buf export` of the commit.
