# 自动化

几个应用之间的小流程：一步步画出来、自己跑、每次做了什么都查得到

Made by `python3 tools/new_app.py flows`: one Worker (`worker/`) on `flows.<zone>` that answers the owner's page
behind Access and an `Ops` entrypoint Home reads. Its catalog entry, Home tile and status binding, app switcher row,
Deploy release job and registrations all follow [app.toml](app.toml) (`python3
tools/service-catalog/catalog.py` writes them; [docs/service-catalog.md](../docs/service-catalog.md)).

## Before its first real use

1. Merge it: once its CI on `main` is green, Deploy releases the Worker. Without an Access application every owner
   request is UNAVAILABLE, and Home shows `access_not_configured`.
2. Add its Access application: an `[[access]]` rule in `app.toml` (kind `owner`, `paths = [""]`), then the steps of
   [infra/README.md "Adding an app"](../infra/README.md#adding-an-app) (Infra apply, the recorded identities, the
   committed `ACCESS_AUDIENCE`). That commit also raises `deploy/deploy-vars.mjs`'s guard to `'strict'`, and the
   release then checks that Access answers on `/`.
3. Once it holds data, declare its backup, second copy and restore drill in `[platform]`.

## Checks

`bazel test //flows:check`: the Worker's type checks and lint, its bundle size, and the running Worker while what it
depends on fails (`faults/`).
