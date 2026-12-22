# A glibc base for a private image

Branch: claude/project-thread-vs9fxx
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `MODULE.bazel` pulls `gcr.io/distroless/base-nossl-debian13` (glibc and certificates, no shell) by digest as
  `@distroless_base_linux_amd64`. A private image moves to it from the Python base: its program is a static Go binary,
  but it runs a second one that needs glibc, which `@distroless_static_linux_amd64` does not have. The base merges first,
  since the private change is checked against the public files on main.
- `tools/bazel/ci/private_diagnostics.py` knows the step `image`, which private releases that publish an image already
  log, so a release that stops there shows it.

## Remaining

- The private change, in its own pull request.

## Evidence

- `bazel build @distroless_base_linux_amd64//:all`, and the private image's container test on it (read-only root, no
  network, user 1000) pass locally; `MODULE.bazel.lock` does not change.

## After release

- Nothing to check: nothing public uses the base.
