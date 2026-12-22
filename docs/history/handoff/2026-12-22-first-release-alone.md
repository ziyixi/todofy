# A new application's failed first release holds back only itself

Branch: claude/first-release-alone
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The money application's first release failed three times on December 22 (no storage bucket yet, a login name the runner did
not know yet), and Home and Personal MCP, which bind it, waited more than two hours for it.

- `desired.py` names the Workers without a verified release in the output `unreleased`; a generated Deploy job goes on past
  one of them whether it succeeded, failed or waits for its retry. It still runs after it, so an application whose first
  release succeeds is live before the units that bind it.
- Nothing binds a missing Worker: the release recipe already leaves a placeholder that answers 503
  (`tools/cloud-release/placeholders.py`), and the application's own release replaces it.
- Unchanged: a unit that was released before holds the units that wait for it when its release fails, and so does a VPS
  service, which has no placeholder.
- The login probe asks a public resolver for a new name (`tools/deploy-probes/access.sh`, in the fifth train).

A branch push also looks further back for a run it can build on: at the nearest twelve commits, not four
(`tools/bazel/ci/releases.py`). On December 22 a push of five small commits after a green run checked everything again,
14 minutes instead of about 6. Each commit costs two reads of GitHub's API, and what a found run proves is unchanged.

Not done: a new application's bucket is still made only after its first release failed and the reconcile found the difference.

Checks: `test_deploy_order.py` reads the real job conditions with a failed first release, with one of an application that ran
before and with a VPS service; `test_desired.py`, `test_catalog.py` and `test_deploy_state_workflow.py` pin the output.
