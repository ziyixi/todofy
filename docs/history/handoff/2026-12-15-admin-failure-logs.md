# Private administration keeps a failed operation's log, sealed, like the private release

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: private-lane

## Goal

The previous change (archive `2026-12-15-release-failure-logs.md`) made every caller of the private release
(Private lane, Private operations, Deploy's cluster-only steps) keep a failed operation's log as a sealed artifact.
Private administration runs the same entry point in its own job, so its failures still lost their log.

## Done

- `.github/workflows/private-admin.yml`: on failure the entry step runs `private_failure_logs.py keep` before its trap
  removes the log (`PRIVATE_FAILURE_LOGS_NOT_KEPT` notice if it cannot; status unchanged), then two `if: failure()`
  steps seal the kept directory with the same script as Private Bazel and the private release (revision: the source
  the job selected) and upload only `private-failure-logs-<operation>-<attempt>`, kept 3 days.
- `.github/scripts/test_private_release_workflow.py`: the keeping test also runs the administration step; the secret
  name test covers its entry step; the seal/upload test checks its last two steps.
- `docs/ci-cd.md`: the private release output paragraph names Private administration.
- A source selected before the keeping tool existed has no `keep`: the step prints the fixed notice and keeps nothing.

## Checks

- `.github/scripts` from the repository root with `PYTHONSAFEPATH=1`: test_private_release_workflow (34; only the
  private-checkout history test fails in a container without the private submodule, as on main), test_private_checkout
  callers test, test_workflow_lint, test_github_workflows, test_python_types.
- actionlint, zizmor (pedantic), ruff, doc links, handoff check.
