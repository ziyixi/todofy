# A failed private release operation keeps its log, sealed, for diagnosis

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: private-lane

## Goal

A private release that failed left only fixed codes in the public log (`PRIVATE_PUBLICATION_FAILED` plus the
deduplicated diagnostics); the entry point's runner log, the only record of why, was deleted with the runner. The
next failure must be diagnosable without rerunning it, and without any private name or secret reaching a public place.

## Done

- `tools/bazel/ci/private_failure_logs.py keep --log LOG --directory DIR`: writes the log's last 4 MiB to
  `DIR/operation.log` (0600, directory 0700) after dropping the runner's `::add-mask::` lines and replacing with `***`
  every masked value and every piece of a variable whose name says it holds a secret (`SECRET_NAME`: whole value, each
  line, JSON string values, `name = "value"` settings; pieces shorter than 8 characters stay). Prints nothing, or one
  fixed code on stderr.
- `.github/workflows/private-release.yml`: the entry step runs `keep` only when the operation failed, before its trap
  removes the log (a failure to keep prints `::notice::PRIVATE_FAILURE_LOGS_NOT_KEPT` and leaves the exit status as it
  was). Two new steps after the gate report, both `if: failure()`: `Seal the kept private failure output` (the same
  script as Private Bazel's: key from the private checkout's tree id plus the private salt) and the upload of only
  `private-failure-logs.bin` as `private-failure-logs-<operation>-<attempt>`, kept 3 days. The ledger step stays last.
- Tests: `tools/bazel/ci/test_private_failure_logs.py` (`Keep`: redaction, tail, seal round trip, refusals, escapes);
  `.github/scripts/test_private_release_workflow.py` (a failed operation keeps a redacted log and a successful one
  none; every `secrets.*`/`github.token` variable of the entry step matches `SECRET_NAME`; the seal and upload steps,
  their order and conditions; the gate-report test allows the second upload).
- Docs: `docs/ci-cd.md` (private release output), `tools/bazel/ci/README.md`.

## Checks

- `tools/bazel/ci`: test_private_failure_logs (12, one skipped without a private checkout).
- `.github/scripts` from the repository root: test_private_release_workflow (34; the private-checkout history test
  fails in a container without the private submodule, as on main), test_private_lane_workflow, test_workflow_lint,
  test_github_workflows, test_bazel_ci seal-step and entry-point tests, test_python_types; the workflow tests also with
  `PYTHONSAFEPATH=1`, as Bazel runs them (the step harness drops it, as a runner never sets it, so the keeping tool
  imports its neighbour; the first CI run failed without that).
- ruff check/format, actionlint, zizmor (pedantic), doc links, handoff check.

## Follow-up

- The private repository's `ci/README.md` ("Failure output of the private checks") names only the check artifacts;
  its next change can add `private-failure-logs-<operation>-<attempt>` from a failed release (the opener reads both).
- To read one: `gh run download <run> -n private-failure-logs-release-<attempt> -D /tmp/sealed`, then
  `python3 ci/failure_logs.py /tmp/sealed/private-failure-logs.bin /tmp/opened` from a private checkout holding the
  pinned commit.
