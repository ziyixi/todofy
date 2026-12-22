# The entry for programs after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: api, dashboard, storage
Check: owner: none; an agent follows the steps below in the next pull request

## Remaining

1. Infra auto apply makes the bucket `api-backups`, the owner's Access application and the bypass for the programs'
   addresses. Until then every owner request is UNAVAILABLE and Home shows `access_not_configured`.
2. The second pull request records what now exists: the application and its audience, the namespace `api-state`
   (`config/resources.toml`, `infra/ids.tf`, `api/wrangler.toml` through `tools/cloud-config/generate.py`), raises the guard in
   `api/deploy/deploy-vars.mjs` to `'strict'` and empties `FIRST_DEPLOY_PENDING`.
3. Then, on the live page: make a program that may read, call `/directory` and one method with its key, stop it, and see
   the next call refused.

## After release

- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
