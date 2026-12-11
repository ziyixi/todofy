# Automatic dependency upgrades

Branch: claude/project-thread-lethzq
Status: merged
Archived: 2026-12-11

## Done

- `.github/renovate.json` for the Mend-hosted Renovate app: grouped pull requests per ecosystem, a 3-day release
  age, security fixes at once, Renovate's own squash merge of green minor and patch updates, and `deps:pass` groups
  (majors, 0.x minors, the Cloudflare toolchain, Node.js/Go/Python/Bazel toolchains, Playwright, Protobuf, googleapis,
  release-recipe actions, the Mac app, the Cloudflare provider) left to the scheduled runs. Checked with
  `renovate-config-validator --strict` and a local `renovate --platform=local --dry-run=lookup` (groups and branch
  names as intended; the Python image base digest and the notebook library's floors are left alone).
- `MODULE.bazel` hoists Vitest by name instead of by its pnpm key, which changed with every Vite/Vitest/jsdom/@types/node
  bump and hoisted nothing when stale.
- `test_dependency_workspaces` fails while `uv.lock` was not resolved from the current constraint pins (Renovate
  cannot run `uv lock` for them).
- [docs/dependency-upgrades.md](../../dependency-upgrades.md): the groups and the runbook of the scheduled daily check
  and the upgrade pass; linked from the dependency guide and the documentation index.

## Next

- Natural-run acceptance: [handoff/dependency-upgrades-acceptance.md](../../../handoff/dependency-upgrades-acceptance.md).
- The Duet report channel (`run_report`) lands in its own pull request.
