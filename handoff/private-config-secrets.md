# Private release settings become secrets

Branch: claude/private-config-secrets-17964017029880
Status: in-progress
Updated: 2026-12-04

## Done

- Actions prints each step's env in the public log and masks only secrets, so the private release's deploy settings
  and cluster CA, read as repository variables, were printed in every private release job's log. The private release
  now reads both from `production` secrets of the same names (`PRIVATE_DEPLOY_VARS`, `K3S_CLUSTER_CA`), declared
  by the reusable workflow and passed by all its callers (CI's observer and private deploy, private operations, and
  the private lane's identity and release jobs). The private code reads the same env names, so no private change is
  needed.
- `release`, `finish-worker` and the migration cutover and rollback refuse to start without either setting
  (`PRIVATE_DEPLOY_VARS_MISSING`, `K3S_CLUSTER_CA_MISSING`), before any action; empty deploy settings are `{}`.
- A test keeps every variable any workflow or action reads on a reviewed list of public values.

## Remaining

- Before merge, the owner creates the two `production` secrets with the variables' values (piped, never shown).
  Merging selects a private release (the workflow is one of its inputs), which must find both.
- After the merge release shows both settings masked, delete the two repository variables and the logs of the
  earlier runs that printed them (owner's decision); unattended, those logs expire after about 30 days.
