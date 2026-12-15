# Secrets tool: the owner's approval wait and local runs from 1Password

Branch: claude/project-thread-7x7qei
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done on this branch

- `tools/github-secrets/secrets_store.py`: an `op` call without a service account's token (the owner's app, which
  asks for Touch ID) waits up to `APPROVAL_TIMEOUT` (600 s) instead of 60 s; so does `create_root`. The first owner
  run of the one-time setup failed with `OP_UNAVAILABLE` because nobody answered within 60 s.
- `put.py root` says to revoke the read-only service account it replaced: the CLI cannot revoke one.
- `put.py run NAME[=VARIABLE]... -- COMMAND`: a local tool gets the named secrets' values in its environment, read
  from 1Password, so the owner keeps no plaintext copy in a file. The infra scripts' docstrings and the tfvars example
  point there (store a values file as the INFRA_TFVARS item, then delete the file).
- Tests: the owner's app gets the long wait, a service account the short one; `run` hands only the environment the
  values and refuses unlisted names, missing items, bad variable names and no command. README notes all three.

## After merge

Nothing: the change only runs on the owner's machine, at the next `put.py` use.
