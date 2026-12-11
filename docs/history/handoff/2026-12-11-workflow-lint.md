# Linters for workflows, composite actions and shell scripts

Branch: claude/project-thread-th5sdn
Status: merged
Archived: 2026-12-11

## Done

- `.github/scripts/test_workflow_lint.py` (in `//.github/scripts:audit_test`): actionlint over every workflow (with
  ShellCheck on each `run:` script), ShellCheck over each shell step of `.github/actions/*` and every tracked `*.sh`;
  any finding fails. zizmor (offline, pedantic persona) over `.github`, frozen per file and audit in
  `workflow_lint_baseline.json` (96 findings in 12 files): only a rise fails.
- Locked tools: actionlint 1.7.12 as a Go tool in the root `go.mod` (`@com_github_rhysd_actionlint//cmd/actionlint`;
  actionlint-py has no wheel), ShellCheck 0.11.0 and zizmor 1.33.1 in the root `uv.lock`'s `lint` group.
- Fixed the five existing ShellCheck findings: one grouped redirect, a simpler case pattern in private-checkout, and
  `disable=SC2016` with a reason where single-quoted backticks or `$1` are meant literally.
- `.github/actionlint.yaml` ignores only concurrency's `queue` key (newer than actionlint 1.7.12);
  `.github/zizmor.yml` turns off `self-repository`, because actionlint rejects the `uses: $/...` form it asks for.

## Next

- Burn down the frozen zizmor findings: document each job permission (46 undocumented-permissions), name content-config's
  two jobs, list explicit secrets instead of `secrets: inherit` (18), move worker-deploy's literal inputs into `env`
  (18 template-injection; test_composite_actions.py already keeps them literal per app).
- Turn `self-repository` back on once actionlint reads `uses: $/...`.
