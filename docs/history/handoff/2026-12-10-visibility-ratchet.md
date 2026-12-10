# Public visibility does not grow

Branch: claude/project-thread-b2kqyz
Status: merged
Updated: 2026-12-10
Archived: 2026-12-10

## Done

- `.github/scripts/test_visibility.py` counts the `//visibility:public` strings of every BUILD and `.bzl` file per
  owner (each app, `proto`, each `packages/<name>` and `tools/<name>`, the rest by first directory) against
  `.github/scripts/visibility_baseline.json` (386 today) and fails on any difference: a rise needs its reason in the PR,
  a fall is kept with `--write-baseline`. AGENTS.md and docs/bazel.md say which grants to use instead.
- No bulk conversion to `package_group`: each app's packages already default to `//<app>:__subpackages__`; a
  `package_group` cannot name the private repository, which names about 30 public labels; most public targets are
  generated npm links.

## Next

Carried by the next branch's own handoff:

- S1 (one base config per tool in `tools/config/`), then C8, then C7.

## Merge order and checks

- Releases nothing (a test and docs).
