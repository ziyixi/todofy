# Pin the private guarded-path check and run it in Private Bazel

Branch: claude/project-thread-gvj3gz
Status: in-progress
Updated: 2026-12-04

## Done
## Remaining
- Shared guarded-path cases for Home's test and the private check; the plan-job step; the pin.
## Merge order
1. The private PR (merge commit). 2. This PR moves the gitlink to that merge commit, CI green again, squash-merge.
## Evidence
## After release
- Main's Private Bazel plan job prints GUARDED_PATHS_OK; nothing deploys (release=false).
