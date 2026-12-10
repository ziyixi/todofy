# The vault checklist leaves out the secrets every release writes

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- A Worker in app.toml may name `release_secrets`: a subset of its `manual_secrets` that every release writes again
  from its own inputs. `completeness.py --vault-checklist` leaves them out (a rebuild makes them again, no vaulted copy
  is needed); the secrets map, drift and cloud-config read them as manual secrets as before.
- Home declares its ops policy parts (`OPS_POLICY_00`..`14`) and private registration parts (`PRIVATE_CATALOG`,
  `_01`..`_07`): the checklist goes from 51 to 28 names. The private vault tool reads the checklist row by row, so it
  needs no change.
