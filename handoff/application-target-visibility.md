# Limit Bazel visibility to the packages using each target

Branch: codex/narrow-application-visibility
Status: in-progress
Updated: 2026-12-21

## Work

Limit the four reviewed applications’ public grants to their actual callers. Give root checks and release targets the same root-package access as the UI. Keep the two files consumed across repositories visible and preserve build, test and release dependencies.
