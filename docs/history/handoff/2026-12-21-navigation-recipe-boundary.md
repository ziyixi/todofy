# Keep the release TOML reader out of navigation bundles

Branch: codex/decouple-navigation-from-release-recipe
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Build the two navigation modules with the workspace’s pinned TOML parser. Leave Wrangler checks and the deployment guard on their own reader. Extend the existing recipe reachability test to cover the two web bundle inputs and archive the canary follow-up.

## Evidence

The extended recipe test first caught both unwanted paths, then passed. Bazel `allpaths` is empty from both release targets to the guard reader. Among the Worker release targets and recipe, only the recipe reaches that reader. Both web bundles retain all seven file hashes. Bazel ran pnpm 11.29.1 offline and checked the frozen lock. Only the root importer gained the existing catalog entry. All 86 uncached Bazel targets passed across both apps, the guard, CI, release tooling, handoff and repository checks. Check the next main CI, each affected release and reconciliation.
