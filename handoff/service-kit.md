# One way to write a service

Branch: claude/project-thread-qtnp77
Status: in-progress
Updated: 2026-12-22
Area: platform

The owner asked on 2026-12-22 for one service framework for Workers and VPS services: interfaces in proto, declarations in
app.toml, build files by macro, plugins, and tests that run the real program while its dependencies fail. The guides are
[service-kit](../docs/service-kit.md) and [service-plugins](../docs/service-plugins.md).

## Done

- The kit, its fault tests, the plugin interface and the first plugin (`packages/backup-copy`, in Links).
- Links: its back end's build files went from 906 lines to 64; the bundle is the same file. Its D1, Home, Storage and
  Access can hang or fail in tests. Two waits without an end were found and given limits.
- KV store: its HTTP layer is generated from proto (501 lines to 242; 561 recorded answers identical). A blob read
  waited 508 s for a silent Storage; now at most 25 s.
- `common.operations.v1` for work that outlives its request and `common.jobs.v1` for a service's scheduled jobs.

## Remaining

1. After the release: Links redirects and its console opens; the KV store's `/healthz` names the released commit and a
   job of the link graph reads and writes.
2. One pull request per service: all its plugins, and its old code deleted. Newsletter late.
3. The same Links tests against `workerd` on the VPS's Linux, with the interface to Cloudflare's features held by a check.
4. The release declaration generated from app.toml, and a uniform hold before a release.
