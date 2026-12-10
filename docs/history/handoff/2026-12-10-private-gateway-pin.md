# Pin the private gateway's shared Access check

Branch: claude/project-thread-b2kqyz
Status: merged
Archived: 2026-12-10

## Done

- The `private` gitlink moves to the private `main` commit where a private application's gateway checks its
  machine callers with `packages/edge-auth` (its machine-only policy, added by the owner-app front door change)
  instead of its own JWT code, and ships as a Bazel-built bundle.

## Next

- The private application's release and its post-release check are recorded in the private repository's own
  handoff.
