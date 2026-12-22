# Read a release's merge time from the commit object

Branch: claude/release-times-1797929895
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The job that records what production runs read a commit's merge time from GitHub's commit page, which also carries the
patch of every changed file. The first merge train's commit is 1.2 MB there, past the reader's 1 MB bound, so the record
stopped at `PROVIDER_RESPONSE_TOO_LARGE` from 08:48Z on. It now reads the commit object, which has the same time and no
files.

- Checked: the tests of `tools/deploy-state`; a real read of that commit gives the same time in under 10 kB.
- After the merge: the next `Deploy state` run on main ends green and `releases.json` names the new releases.
