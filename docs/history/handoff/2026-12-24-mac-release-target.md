# The Mac app's release after main has moved on

Branch: claude/project-thread-6e3a5p
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24
Area: tasks, workflows

On 2026-12-24 the Mac build of `81d15731a` waited more than two hours for a machine, passed, and its release was refused
with HTTP 403. GitHub refuses a release on a commit whose workflow files differ from the default branch, unless a branch
or tag already points at the commit, and `GITHUB_TOKEN` cannot be given that right
([REST API, "Create a release"](https://docs.github.com/en/rest/releases/releases#create-a-release)). `main` had changed
two workflow files meanwhile, so no re-run could have helped.

The job now names `main`'s newest commit when a workflow file changed and the app did not
(`.github/scripts/mac_app_changed.py --release`, on the comparison of todofy#1288). When the app changed too, the run of
that push publishes. The changes that were waiting (todofy#1267 and #1281) went out before this one, with a fresh run on
the newest `main`: version 1.0.3507.
