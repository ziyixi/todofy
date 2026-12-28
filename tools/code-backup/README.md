# Code backup

Both code repositories live only on GitHub: this one and the private one `.gitmodules` names. So do the releases and
their assets, and the pull requests with their reviews and comments. `code-backup` keeps a
copy of all of it in Dropbox, through Storage, once a day, and proves each copy restores.

- `backup.py`: the job (`packages/py-jobkit`, job `code-backup`).
- `github_export.py`: this repository's GitHub records and release assets.
- `restore.py`: the restore, standard library and `git` only. A copy travels in every backup folder.
- `.github/workflows/code-backup.yml`: runs it daily at 10:47 UTC on `main`, and on demand (Run workflow; `full`
  forces a full bundle).

## What a backup holds

Everything goes into Storage's namespace `code-copies` (`/namespaces/code-copies/` in the Dropbox App folder):

| Key | What |
| --- | --- |
| `backups/<YYYY-MM>/<time>/<repo>/full-NNNN.part` | A full `git bundle` of every ref, in 16 MiB parts (weekly) |
| `backups/<YYYY-MM>/<time>/<repo>/incremental-NNNN.part` | What is new since that week's full bundle (daily) |
| `backups/<YYYY-MM>/<time>/todofy/github.json.gz` | Pull requests, issues, comments, review comments, releases, labels, milestones, environments, rulesets |
| `backups/<YYYY-MM>/<time>/restore.py` | The restore that reads this format |
| `backups/<YYYY-MM>/<time>/manifest.json` | Written last and alone: the run is complete only with it |
| `assets/<sha256>` | Each release asset once, by content |
| `drills/<YYYY>/<time>.json` | Written only after the run's drill passed |

Every ref is kept: branches, tags, pull request heads (`refs/pull/*/head`), and orphan branches such as `deploy-state`.
Only GitHub's synthetic `refs/pull/*/merge` refs are left out, since GitHub rebuilds them from the heads.

A full bundle is written when the newest one is older than six and a half days (about weekly), or when asked; in
between, each day writes one incremental bundle of every object the current refs reach that the week's full bundle
lacks, so a restore needs at most two bundles. A day on which no ref moved writes no bundle: its manifest points at
the previous ones. A force-push is fine: the manifest records the refs exactly as they are, and the restore sets
them so.

Not kept: Actions secret values (GitHub never hands them out; [rebuild](../../docs/rebuild.md) says where they come from),
container images in GHCR (rebuilt from the code), Actions logs and artifacts, and the private repository's GitHub
records (the job reads it with a deploy key, which sees only git). Nor are repository variables: a workflow reads them
only by printing them into its public log, and the code names every one.

There is no encryption: the other backups in Dropbox are plain too, and a key kept on GitHub would be lost with the
very thing this guards against. The job deletes nothing; Storage retires old runs by rule, keeping the newest 7, the
drill-proven one and every file a kept run's manifest names
([retention](../../storage/docs/code-backup.md#retention)).

## The manifest

`format` is `code-backup-v1`; `created` is the run's time. `repositories` lists each repository with its `name` and:

- `refs`: every ref and the object it points at; `head`: the default branch.
- `bundles`: one or two (the full one, then the incremental one), each `{kind, created, bytes, sha256, parts}` with
  parts of `{key, bytes, sha256}`. The full one also has `tips`, the objects its refs pointed at, and the incremental
  one `prerequisites`, those of them it builds on.
- `metadata` (this repository only): `{key, bytes, sha256}` of `github.json.gz`.

`assets`, beside `repositories`, has `{repository, tag, name, key, bytes, sha256}` for each release asset.

A repository that cannot be read, or whose upload Storage refuses, keeps the entry of the previous run, so the manifest
always describes both and names only stored objects; the run then fails with that repository's code.

## Runs and failures

On `main`, a scheduled or dispatched run uploads (`CODE_BACKUP_MODE=upload`). Every other run (a push touching the
job, on any branch) is a dry-run: it writes the same objects into a local folder and drills from there, with no
Storage key.

Each run logs a `started` line, a `records` line with counts, then `done` with counts, or `failed` with one fixed code
(those `backup.py`, `github_export.py` and [`jobkit`](../../packages/py-jobkit/src/jobkit.py) declare, plus
`drill_<code>` for each of `restore.py`'s `CODES`), each with `duration_ms`. No log names a ref, a commit, a key, a URL
or the private repository.

The Storage key is HKDF-SHA256 of the Fleet report key under `todofy storage code-backup v1`
([Storage's side](../../storage/docs/code-backup.md)). The private repository is cloned with the deploy key the
private checkout already uses.

Storage warns on Home when no run committed for 36 hours or no drill passed for 8 days, and Home warns when the
workflow's newest run on `main` failed (`actions_code_backup_failed`).

## Restore

Download all of `namespaces/code-copies/` from the Dropbox App folder, keeping its folders, then run the newest run's
script. The newest run's folder alone is not enough: most days its manifest names the week's full bundle, which lies in
an earlier run's folder.

```sh
python3 <download>/backups/<month>/<time>/restore.py <download> backups/<month>/<time>/manifest.json <target>
```

It writes `<target>/<repo>.git` (a bare mirror with every ref), `<target>/todofy.github.json.gz` and
`<target>/releases/todofy/<tag>/<asset>`, checking every part and asset by size and SHA-256, every ref against the
manifest, and the result with `git fsck`. It never writes into an existing target. To work from a restored mirror:
`git clone <target>/todofy.git`. To restore both repositories to GitHub, create two empty repositories and push the
branches and tags of each one.

```sh
git -C <target>/todofy.git push <url> 'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'
```

GitHub owns `refs/pull/*` and rejects a mirror push that includes these refs. The heads remain in the local mirror.
The exported pull request text is in `todofy.github.json.gz`. Update `.gitmodules` before the next backup if the
private repository moved, and recreate releases from `releases/`.

The [rebuild drill](../rebuild-drill/README.md) runs the job, restores both synthetic repositories and pushes them
to new local mirrors. Its test driver maps one synthetic release URL to loopback. Production downloads require HTTPS.

Without the script, the bundles are plain git: join the parts in order (`cat full-*.part > full.bundle`), then
`git clone --mirror full.bundle repo.git` and `git -C repo.git fetch ../incremental.bundle '+refs/*:refs/*'`.

Tests: `bazel test //tools/code-backup:check`, or `python3 -m unittest discover -s tools/code-backup/tests` with
`PYTHONPATH=packages/py-jobkit/src:tools/code-backup`.
