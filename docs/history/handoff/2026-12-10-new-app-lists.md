# A new app needs no entry in the wrapper table or the apps' test snapshots

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Why

- A trial app copied from an existing one passed every generator, and 13 checks still named the apps by hand. This
  branch removes the ones that were only lists; the rest (workspace registration and template copies) are the
  scaffold's job (`tools/new_app.py`, next).

## Done

- `.github/scripts/drift_desired.py`: the deploy-vars wrapper table is found from the release units: a unit of one
  Worker has its wrapper at `<config directory>/deploy/deploy-vars.mjs`; `WRAPPER_EXCEPTIONS` keeps Model Router's
  (under `tools/`) and Todofy's (Python, two Workers). The table equals the hand list it replaces.
- Snapshot tests keep checking every existing app and let a new one join: the Cloudflare apps
  (`test_catalog`), the Workers of the P5 metadata snapshot, Access owner applications (`test_infra_config`).
- `test_worker_release_workflow`: the deploy token reaches only `CLOUDFLARE_API_TOKEN` (5 recipe steps) and the
  generated `cf-api-token` inputs, instead of a total that changed with each app.

## Checks

- Full `.github/scripts/test_*.py` (except the two local-only private ones), tools/service-catalog and
  tools/cloud-config tests; `drift_desired.py --check` unchanged output.
