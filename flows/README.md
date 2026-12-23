# 自动化

几个应用之间的小流程：一步步画出来、自己跑、每次做了什么都查得到

Made by `python3 tools/new_app.py flows`: one Worker (`worker/`) on `flows.<zone>` that answers the owner's page
behind Access and an `Ops` entrypoint Home reads. Its catalog entry, Home tile and status binding, app switcher row,
Deploy release job and registrations all follow [app.toml](app.toml) (`python3
tools/service-catalog/catalog.py` writes them; [docs/service-catalog.md](../docs/service-catalog.md)).

## Before its first real use

1. Merge it: once its CI on `main` is green, Deploy releases the Worker. Without an Access application every owner
   request is UNAVAILABLE, and Home shows `access_not_configured`.
2. Add its Access application: `app.toml` already declares `[[access]]` (kind `owner`, `paths = [""]`), `[platform.backup]`,
   `[platform.second_copy]` (`flows-copies`), and `[platform.restore_drill]` (`by = "storage"`). After Infra apply creates
   the bucket and Access application, commit the recorded identities and `ACCESS_AUDIENCE` per
   [infra/README.md "Adding an app"](../infra/README.md#adding-an-app), and raise `deploy/deploy-vars.mjs`'s guard to `'strict'`.
3. Keep Watch's existing Tasks notifications until `page_changed` and `page_broken` are verified live; cut over in a
   follow-up PR ([docs/design.md](docs/design.md)).

## Checks

`bazel test //flows:check`: the Worker's type checks, lint, unit tests, AI prompt exams, bundle size, web UI check, and
the running Worker while what it depends on fails (`faults/`).
