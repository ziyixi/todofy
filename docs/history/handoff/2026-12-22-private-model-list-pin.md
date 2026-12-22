# Pin the private model list, and four private fixes

Branch: claude/project-thread-yn09sb
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Only the private pointer moves. It carries five private branches, so that all take one CI run:

- A private application's default models become data in a directory of their own, apart from its code. The values stay
  as they were.
- Dates that would have stopped working at the turn of the year, in one form and one test.
- Two sets of corrections to a private batch application: what it reads into a link, and a missed page that no longer
  ends a release.
- Private fixes from a read of the whole repository: a backup time, empty queries and which releases a change needs.

The changes, their checks and what to look at after the release are in the private repository's own handoff files. The
pin merges after the private pull request, through `merge_ready.py --merge`.
