# Browser checks install only the browser they start

Branch: claude/browser-host-1797952500
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- CI's browser groups (and the new-account drill's) install Chromium's OS libraries; WebKit's are added only when the
  group holds a test tagged `webkit`. One test has the tag: Recall's extension options page.
- `tools/bazel/ci/browser_host.py` reads the group from the plan, asks Bazel for the tag and runs the operator that
  already existed for the website release and the private checks (`//tools/bazel/browser:install_chromium_dependencies`).
- The step ends after 10 minutes. On 2026-12-22 a slow package mirror held one job in it for 33 minutes.

## Evidence

- Measured over 36 browser jobs of green runs: the step took 57 s at the median, 119 s at p90, 145 s at most, of jobs of
  6 to 10 minutes. Its log shows 222 MB and 181 new packages. Chromium's alone took 12 to 17 s in the private checks.
- The branch's own CI run holds both cases: `BROWSER_HOST group=… webkit=0` and `webkit=1`.

## After the merge

Nothing to do. A new WebKit test without the tag fails at its start for a missing library: add the tag.
