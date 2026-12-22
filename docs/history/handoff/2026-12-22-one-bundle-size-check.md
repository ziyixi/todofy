# One bundle size check

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The 16 copies of `deploy/bundle-size.mjs` and the template's are gone. `bundle_size_test`
  (`tools/bundle-size/defs.bzl`) holds each Worker's bundle to the shared guard; `worker_deploy()` calls it, so a new app
  has it without a file.
- A release no longer measures the bundle a second time: it publishes the bytes the test read. `worker-deploy` lost its
  `bundle-size` input.

## What to know

- The release action is part of the shared recipe: this change releases the canary, the other Workers run their
  check-only pass.
