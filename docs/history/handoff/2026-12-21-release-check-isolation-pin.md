Branch: claude/project-thread-43ybt7
Status: merged
Updated: 2026-12-22
Archived: 2026-12-21

# Release check isolation pin

## Done

- The private lane's daily run and a dispatch on `main` now release what the newest private release left deferred,
  however far `main` has moved on since and whatever their own plan selects (`private_lane.select`, `_planned`). Before,
  they did so only while the source was still the deferred release's own parent, so one unrelated commit on `main` left
  it waiting for the next private change. A run after CI still does not retry it, and nothing extra runs without a
  deferral.
- The private half (one private application's failed or unread release check no longer holds the other applications
  back) reached `main` with an earlier pin, so this branch no longer moves the pin. Details are in the private
  repository.

## Merge order

None left: the private change is merged and pinned on `main`, and this branch changes public files only.

## Evidence

`test_private_lane`, `test_private_lane_workflow`, `test_private_revision` and `test_github_workflows` passed locally;
the new case fails on the old code. The private tests, Ruff, mypy and the handoff checks passed locally. This branch's
CI covers the rest.

## After release

Check that the private lane settles and the reconcile of the same commit passes. The first daily run after a deferral
shows `release=true` in `PRIVATE_LANE_SETTLED`, and the newest private deployment record no longer says `deferred`.
