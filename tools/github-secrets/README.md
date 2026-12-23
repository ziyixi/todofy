# GitHub secrets from 1Password

This repository's GitHub Actions secrets are copies. Their source is 1Password: each secret is one item, titled
`todofy/github/<NAME>`, in the vault and with the tag that [`config/github-secrets.toml`](../../config/github-secrets.toml)
names, and that file lists every secret a workflow reads with its scope (`production` or `repository`), and under
`[optional]` the ones that may hold no value. The
[Secrets sync](../../.github/workflows/secrets-sync.yml) workflow copies the items into GitHub; nothing else writes a
GitHub secret ([规则 SECRETS](../rules/rules.toml)).

- `sync.py`: the workflow's job, on `main` every hour, on a dispatch and when the file or this tool changes.
- `put.py`: the owner's side, on the owner's machine with `op` signed in through the 1Password app and `gh` signed in.
- `secrets_store.py`: the manifest and the two command-line tools (`op`, `gh`); values pass only through stdin and
  memory, never an argument, a file or output.

## What a sync run does

It lists the vault's tagged items (no value), reads its own GitHub token from the item `token_item` names, lists
GitHub's secrets (names and edit times only; GitHub never returns a value) and compares them with the ledger the
previous run on `main` kept as the `secrets-sync-ledger` artifact: for each secret, the item version and the GitHub
edit time it had when the sync last wrote it.

| Case | What the run does | Result |
| --- | --- | --- |
| Item changed | Reads that item and writes the secret | green |
| Secret changed or deleted on GitHub since the last write | Writes the item's value back | red: `SECRETS_SYNC_EDITED_ON_GITHUB` / `SECRETS_SYNC_DELETED_ON_GITHUB` |
| The file names a secret with no item, or with more than one | Leaves GitHub as it is | red: `SECRETS_SYNC_MISSING_ITEM` / `SECRETS_SYNC_DUPLICATE_ITEM` |
| An `[optional]` secret with no item and no GitHub copy | Nothing | green |
| GitHub has a secret the file does not name | Leaves it | red: `SECRETS_SYNC_UNMANAGED` |
| A copy in the other scope | Leaves it | red: `SECRETS_SYNC_WRONG_SCOPE` |
| A name under `[retired]` is on GitHub | Deletes it | green |
| An item under the prefix the file does not name | Nothing | notice: `SECRETS_SYNC_UNUSED_ITEM` |
| No ledger (first run, or `mode=full`) | Writes every secret | green |

So a run reads only the items that changed: a quiet hour costs two 1Password requests. The log and the job summary name
secrets and findings, never values. Home reports a failed run on `main` that no person started
(`actions_secrets_sync_failed`, a security item for the owner) until a later one succeeds.

`gh secret set` drops a value's trailing line breaks, so the sync and `put.py` drop them too: what 1Password holds is
what GitHub holds.

## Everyday use

| I want to | Do |
| --- | --- |
| Change a secret | `python3 tools/github-secrets/put.py set <NAME>` (hidden prompt, or the value on stdin); it starts a sync |
| Add a secret | Add it to `config/github-secrets.toml` and to the Adopt step's env in the same change as the workflow that reads it, then `put.py set <NAME>` |
| Remove a secret | Stop reading it and move its name to `[retired]`; the next sync deletes it from GitHub |
| See which secrets have an item | `put.py status` (reads no value) |
| Write every secret again | `put.py sync --mode full`, or dispatch Secrets sync with `mode=full` |
| See what a sync would do | dispatch with `mode=check` |
| Run a local tool that needs secrets | `put.py run NAME[=VARIABLE]... -- <command>`: the values go from 1Password into the command's environment, so no plaintext copy sits in a file |

Never edit a secret on GitHub's settings page: the next sync puts the 1Password value back and fails its run, naming the
secret.

## The sync's own credentials

Two credentials are not copies. `OP_SERVICE_ACCOUNT_TOKEN`, a production secret, is a 1Password service account that
can only read the vault; `put.py root` creates one and puts its token straight into GitHub. The sync's GitHub token
(fine-grained, this repository only, Secrets and Environments) is the item `token_item` names; the owner stores it with
`put.py token`. It never becomes a GitHub secret.

On the owner's machine `op` goes through the 1Password app, which asks for Touch ID: each such call waits up to 10
minutes for the answer (with a service account's token, 60 seconds). The CLI cannot revoke a service account, so a
`put.py root` that replaces a read-only account leaves the old one behind: revoke it in 1Password.

## Moving existing secrets into 1Password

GitHub never returns a value, so the values already on GitHub are copied by a workflow run: `put.py root --write` sets a
short-lived service account that can also write the vault, `put.py sync --mode adopt` runs the Adopt step, which reads
each named secret (`GITHUB_SECRET_<NAME>`) and creates the items that do not exist yet (it never replaces one), then
`put.py root` sets the read-only account again. A name the Adopt run finds on neither side fails it
(`SECRETS_SYNC_NOT_ON_GITHUB`), unless it is `[optional]`.

## A fresh account

`tools/cloud-bootstrap` stores the secrets it generates through `secrets_store.store()`: each name the file lists goes
into its item, a read-only service account is created when GitHub has none, and a sync starts. It refuses until the
sync's GitHub token item exists ([rebuild](../../docs/rebuild.md)).
