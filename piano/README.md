# 练琴

The owner's scores on an iPad at the piano: clear staves, pages that turn while both hands play, a passage that repeats
until it sits, a pencil for fingerings, and a count of what was practised. Every device keeps a whole copy and plays on
without a network; what was done there goes to the others when it can.

| Read | For |
| --- | --- |
| [docs/design.md](docs/design.md) | The way of a piece, storage, files, the API, how devices stay the same, limits and chores |
| [docs/backup.md](docs/backup.md) | Daily backup, second copy, drill and restore |
| [web/README.md](web/README.md) | The page: how it reads a score, turns pages and works without a network |
| [AGENTS.md](AGENTS.md) | Rules for a change here |
| [proto/piano/ui/v1](../proto/piano/ui/v1/piano_ui_service.proto) | The owner API |
| [app.toml](app.toml) | Its place in the catalog: Home tile, Access, platform capabilities |

## Layout

| Path | Holds |
| --- | --- |
| `worker/src/` | The Worker: `index.ts` (login, page, status), `files.ts` (files between requests, the bucket and the page), `state.ts` (the Durable Object), `api.ts`, `checks.ts`, `notes.ts` and `messages.ts` (the owner API), `store.ts` (the tables), `chores.ts`, `backup.ts` |
| `worker/test/` | Node tests of the rules, and `runtime/`: the Worker and its object in workerd |
| `faults/` | The running Worker while R2, Storage, Home, Access or the machine fails ([service kit](../docs/service-kit.md)) |
| `web/` | The page |
| `deploy/` | The deploy variables' guard |

The files' way in parts between page and bucket is shared code: `packages/worker-kit/src/file-parts.ts` and
`packages/owner-client/src/parts.ts`.

## Before its first real use

1. Merge it. The first reconcile on `main` finds its Access application and the bucket `piano-backups` missing, and Infra
   auto apply creates both; when it stops, run "Infra apply" by hand
   ([infra/README.md "Adding an app"](../infra/README.md#adding-an-app)). Until the bucket is there the release fails
   before it writes anything, and Deploy tries it again by itself.
2. The Worker is out: every owner request is UNAVAILABLE, and Home shows `access_not_configured`. Record the
   application's identities and commit `ACCESS_AUDIENCE`. That commit also raises `deploy/deploy-vars.mjs`'s guard to
   `'strict'`, and the release then checks that Access answers on `/`.
3. Record the object's namespace in `config/resources.toml` and take `piano` off `FIRST_DEPLOY_PENDING`
   (`tools/service-catalog/inventory.py`).

## Checks

`bazel test //piano:check`. The page alone: `bazel test //piano/web:check`.
