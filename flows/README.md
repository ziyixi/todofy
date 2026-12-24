# 自动化

几个应用之间的小流程：一步步画出来、自己跑、每次做了什么都查得到

Made by `python3 tools/new_app.py flows`: one Worker (`worker/`) on `flows.<zone>` that answers the owner's page
behind Access and an `Ops` entrypoint Home reads. Its catalog entry, Home tile and status binding, app switcher row,
Deploy release job and registrations all follow [app.toml](app.toml) (`python3
tools/service-catalog/catalog.py` writes them; [docs/service-catalog.md](../docs/service-catalog.md)).

## The tasks about watched pages

`page_changed` and `page_broken` make them since 2026-12-24T07:00:00Z, the time both files name in `start.from`. Watch told
the owner of what happened before it, so that line stays ([docs/design.md](docs/design.md), section 8).

## Checks

`bazel test //flows:check`: the Worker's type checks, lint, unit tests, AI prompt exams, bundle size, web UI check, and
the running Worker while what it depends on fails (`faults/`).
