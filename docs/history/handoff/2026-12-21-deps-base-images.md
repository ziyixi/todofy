Branch: claude/deps-typescript-20261221
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: tools

## Done

- `python_base` and `python_scm_base` in `MODULE.bazel` moved to the 2026-12-19 rebuilds of `python:3.14.11` on
  Debian bookworm: the same Python with the distribution's fixes since the last pin.
- The matching refresh of the private container images has its own pull requests (private, then its pin).
- Renovate no longer proposes Terraform releases for `infra/versions.tf`: the constraint there is OpenTofu's.
- Already current: the distroless base, the AppArmor test package and `kubectl`.

## Verification

- The digests are the ones Docker Hub lists for the two tags.
- CI: `CI gate`, which builds every image from the new bases and runs their tests.

## After the merge

- Deploy rolls every VPS service that is built on these bases.
