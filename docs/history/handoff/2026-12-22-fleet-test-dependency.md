# Fleet's unit test declares the package its Vite config imports

Branch: claude/fleet-test-dep-1797959401
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

`fleet/web/vite.config.ts` reads the Worker's `wrangler.toml` with `smol-toml` from the root's `node_modules`. The bundle
declares both, the unit test did not: it found them only when another target of the same Bazel run had put them into the
output directory. On 2026-12-22 17:00Z nothing in its CI shard had, and `main` went red (`Cannot find package
'smol-toml'`). The test declares both now. Shown with `fleet/` and the package removed from the output directory: red
before, green after. No other app's Vite config imports a package from there.
