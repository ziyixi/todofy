# Pin the private collector image identity fix

Branch: claude/project-thread-6dpc9w
Status: merged
Archived: 2026-12-08

## Done

- Pinned the `private` gitlink to the private commit (`f3b6b50`) whose collector image names only the private source, not this
  repository's commit. A release that repeats the same private commit after a public change no longer gives the
  collector a new image digest, so it no longer restarts the collector and interrupts a running job. Details stay in
  the private repository's archived handoff.

## Verification

- The private shards of this PR's `CI and deploy` run build and test the pinned private sources.
