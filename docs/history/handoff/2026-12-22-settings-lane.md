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
- A new format waits for the release that reads it. `publish_content_config.py` has the image that `deploy-state` names
  read the bundle as well, and `push-settings.ts --reader` the budget reader of the commit that production runs; Deploy
  state starts both workflows again when it records another version of their reader, so the value follows the release.
  An hourly run would not do: GitHub starts this repository's scheduled runs many hours late. Newsletter's models had
  reached the server before the version that reads them, which logged a refused configuration until the release.

After the merge: change one real value through the lane, and record the time from the commit to the new value being live
and the cold run's length in Actions.
