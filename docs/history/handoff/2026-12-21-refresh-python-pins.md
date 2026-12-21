# Refresh the root Python lock

Branch: renovate/python-minor-patch
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Resolve the root dependency lock with the pinned toolchain and recheck direct dependency constraints.

## Evidence

The root regex manager updates the uv constraints without regenerating the lock. Both the workspace audit and the direct dependency check detected stale pins. Bazel ran uv 0.13.17 with the locked Python 3.14.11. The check failed before relocking and passed afterward, with only FastAPI and types-PyYAML changed. All 3 required local targets passed. Additional API and gateway checks passed on 11 targets with one Linux-only container target left to CI. Verify the affected releases on main.
