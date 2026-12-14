# Sparkle 2.11.0 in the Mac app

Branch: claude/deps-sparkle-2026-12-14
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Weekly dependency run, dashboard's Mac app entry: Sparkle 2.10.1 → 2.11.0 in `tasks/mac/project.yml` and the
  packaging script's tool download (version and SHA-256 of `Sparkle-2.11.0.tar.xz`, the same over two downloads;
  the 2.10.1 pin matched its archive the same way).
- Release notes read: 2.11.0 fixes a sandbox-escape advisory, adds optional signed-feed fields and the
  `SUAllowsPackageUpdates`/`SUAllowsKeyRotationBeforeExtraction` options, and warns on unsigned feeds only for
  package or JavaScript updates. The app ships a zip with an EdDSA signature, so its feed and update path are
  unchanged. The Tasks Mac app workflow builds it; main publishes the release and feed.
