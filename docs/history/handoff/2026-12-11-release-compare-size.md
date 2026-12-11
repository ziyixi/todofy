# Releases read comparisons without their file lists

Branch: claude/project-thread-x003io
Status: merged
Archived: 2026-12-11

## Done

- The Private lane's Home deploy failed `PROVIDER_RESPONSE_TOO_LARGE` at "Select the checked source under the release
  lock" (2026-12-11): a forward release compares the app's last release with its source, and after a day of merges
  the first page of that comparison (300 changed files with their patches) passed the 1 MB read bound.
- `tools/cloud-release/api.py` `COMPARE_PAGE`: every comparison is read from its second page of one commit, where
  GitHub leaves the file list out; `status`, the counts and `merge_base_commit` stay. Any other comparison path is
  refused before a request. `control.py` reads both comparisons (forward source, receipt source) that way.

- `//tools/css:check` was red on main since #514 (the Newsletter console's 14-day strip hover, `.strip
  li:has(...)`, outranked every later list rule: no-descending-specificity 53 -> 54). The hover selector is wrapped in
  `:where()`, so it weighs what `.strip li` weighs; nothing else sets a strip day's background. The baseline records
  the lower counts (Newsletter console 50, Mailsort 5).

## Tests

- `tests/test_release.py`: a comparison goes out only with the page, other comparison paths are refused, a body over
  the bound is still refused; the forward-release cases expect the paged path.

## After release

- The next Private lane deploys Home (no Home release since the failure).
