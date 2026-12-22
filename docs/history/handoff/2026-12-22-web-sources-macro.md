# One macro for every web UI's sources

Branch: claude/project-thread-tw6fjk
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

After Home, the other twelve apps' `web/src/BUILD.bazel` are one call of `web_sources` (`tools/service-kit/web.bzl`):
about 7,700 lines of target lists became 110. A new source or test file needs no edit of a build file.

## Done

- Fleet, Links, Mail Hero, Mailsort, Model Router, Money, the Newsletter console, Recall, Storage, Tasks, Watch and the
  component site. Every `dist/` is the same bytes as before.
- One test target for each app (`//<app>/web/src:test/unit_test`), with every test file of the directory in it.
- `web_sources(test_deps = …)`: what only the tests import from outside the directory.
- Left out: Todofy's web UI (its own move to the service kit does it) and the website (a static Next.js site).
