# Fleet's unit test declares the package its Vite config imports

Branch: claude/fleet-test-dep-1797959401
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

`fleet/web/vite.config.ts` imports `smol-toml` from the root's `node_modules`. The bundle declares it, the unit test
did not: the test found it only when another target of the same Bazel run had put it into the output directory. On
2026-12-22 17:00Z nothing in its CI shard had, and `main` went red (`Cannot find package 'smol-toml'`). The test
declares it now. Shown by removing the link from the output directory: red before, green after. No other app's Vite
config imports a package from there.
