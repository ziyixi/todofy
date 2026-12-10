# 示例

A trial app made by tools/new_app.py.

Made by `python3 tools/new_app.py demo`: one Worker (`worker/`) on `demo.<zone>` that answers the owner's page
behind Access and an `Ops` entrypoint Home reads. Its catalog entry, Home tile and status binding, app switcher row,
CI release job, release action and registrations all follow [app.toml](app.toml) (`python3
tools/service-catalog/catalog.py` writes them; [docs/service-catalog.md](../docs/service-catalog.md)).

## Before its first real use

1. Merge it: CI releases the Worker. Without an Access application every owner request is UNAVAILABLE, and Home shows
   `access_not_configured`.
2. Add its Access application: an `[[access]]` rule in `app.toml` (kind `owner`, `paths = [""]`), then the steps of
   [infra/README.md "Adding an app"](../infra/README.md#adding-an-app) (Infra apply, the recorded identities, the
   committed `ACCESS_AUDIENCE`).
3. Once it holds data, declare its backup, second copy and restore drill in `[platform]`.

## Checks

`bazel test //demo:check`: the Worker's type checks, lint and unit tests, its bundle budget.
