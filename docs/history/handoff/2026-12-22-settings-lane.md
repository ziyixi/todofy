# Settings lane in CI

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

A branch that changes only settings (values an application reads at run time, kept in their own directory) runs only the
checks that read them.

- `tools/bazel/ci/settings_lane.py` compares the branch with its merge base; `LANES` maps each settings directory to its
  Bazel target. Changes and the private preparation both ask it; `docs/ci-cd.md` ("Settings") describes the rest.
- On the lane Changes runs the targets as its last step and skips Target Determinator, the repository caches, the plan,
  release selection, the proto comparison, the admission history and the plan upload. The private preparation names no
  pin, so no private job starts.
- A lane run uploads no plan, so main never reuses it and checks the merge in full.

After the merge: change one real value through the lane, and record the time from the commit to the new value being live
and the cold run's length in Actions.
