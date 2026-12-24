# 自动化

几个应用之间的小流程：一步步画出来、自己跑、每次做了什么都查得到

Made by `python3 tools/new_app.py flows`: one Worker (`worker/`) on `flows.<zone>` that answers the owner's page
behind Access and an `Ops` entrypoint Home reads. Its catalog entry, Home tile and status binding, app switcher row,
Deploy release job and registrations all follow [app.toml](app.toml) (`python3
tools/service-catalog/catalog.py` writes them; [docs/service-catalog.md](../docs/service-catalog.md)).

## Watch notification cutover

`page_changed` and `page_broken` are on trial (`trial: true`): their runs are real and kept, but they make no task, because
Watch's own notices still do. Once a real change has gone through a run, a follow-up PR gives both sides the same cutover
time ([docs/design.md](docs/design.md), section 8).

## Checks

`bazel test //flows:check`: the Worker's type checks, lint, unit tests, AI prompt exams, bundle size, web UI check, and
the running Worker while what it depends on fails (`faults/`).
