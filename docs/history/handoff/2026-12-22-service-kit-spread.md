# Every new Worker on the service kit

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `tools/new_app.py` writes a new Worker from the kit: each build file is one macro call, and the login, status, backup
  and second copy are plugins. The component site, the Newsletter console, Money, the trace store and Mail Hero
  ([its own note](2026-12-22-mail-hero-service-kit.md)) are converted, and their old build files, routers and login code
  are deleted.
- One table names every proto package (`proto/bazel/packages.bzl`): a new package is its `.proto` files, a two-line
  `BUILD.bazel` and one entry.
- An app does not build while `app.toml` misses a store, another Worker or a feature only Cloudflare has that its
  `wrangler.toml` binds. `worker_faults(vps = True)` runs the fault tests a second time with workerd serving the Worker by
  itself, as it would on the VPS.
- `.github/scripts/test_service_kit.py` lists the apps that still write their build by hand. The list only shrinks: Home,
  Todofy's outer Worker and the website.
- Found on the way: Mail Hero's administration program looked for wrangler in a directory that no longer exists.

## To do

- Home, the Codex gateway, the platform services and the website; the daily Newsletter last.
- The VPS services' manifests from `app.toml`, after the KV store's scheduled jobs.

## After the release

- Each converted Worker answers at its address and reports to Home as before; the next daily backups complete.
