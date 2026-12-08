# Home tiles for a second private application

Branch: claude/project-thread-xh47t6
Status: merged
Archived: 2026-12-07

## Done

- The `private` gitlink moves to the private commit that adds the second application's two tiles, its Worker and
  its bucket to the private Home catalogue. Home's next release reads them; their probes are public health paths
  outside Access on each tile's own host.
- The same pin carries that application's entrypoint for other apps in this account (service bindings only); its
  own operations release deploys it before any app binds it.
- `tools/bazel/ci/private_diagnostics.py` allows four more step names (`oidc_client`, `oidc_secret`, `owner`,
  `service_tokens`), so an operations release that stops on a bad edge value says which one, without the value.

## Evidence

- Private catalogue tests run through the pinned source on this branch's CI gate.
