# Keep the release TOML reader out of navigation bundles

Branch: codex/decouple-navigation-from-release-recipe
Status: in-progress
Updated: 2026-12-21

## Work

Build the two navigation modules with the workspace’s pinned TOML parser. Leave Wrangler checks and the deployment guard on their own reader. Extend the existing recipe reachability test to cover the two web bundle inputs and archive the canary follow-up.
