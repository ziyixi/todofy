# 组件库

统一的设计语言：令牌、组件和用法示例

Made by `python3 tools/new_app.py ui`: one Worker (`worker/`) on `ui.<zone>` that answers the owner's page
behind Access and an `Ops` entrypoint Home reads. Its catalog entry, Home tile and status binding, app switcher row,
CI release job, release action and registrations all follow [app.toml](app.toml) (`python3
tools/service-catalog/catalog.py` writes them; [docs/service-catalog.md](../docs/service-catalog.md)).

## What it serves

The component library's site (`web/`, built into the Worker's static assets): the design language every UI shares,
from `@ziyixi/ui-tokens` (colours, type, space, shape, glass, motion, night and touch) and one page per component of
`@ziyixi/ui-kit` ([components.toml](../packages/ui-kit/components.toml)) with live examples, their React and HTML, when
to use them, keyboard and screen-reader behaviour, and the Mac counterpart. It holds no data and calls no API.

## Before its first real use

1. Merged: CI releases the Worker, and `infra/access.tf` declares its Access application (`[[access]]` in `app.toml`).
   Until the application exists every owner request is UNAVAILABLE, and Home shows `access_not_configured`.
2. The steps of [infra/README.md "Adding an app"](../infra/README.md#adding-an-app): Infra apply with the `expect` the
   reconcile prints, then record the application's id and AUD in `config/resources.toml` and regenerate (`infra/ids.tf`,
   the committed `ACCESS_AUDIENCE`). That commit also raises `deploy/deploy-vars.mjs`'s guard to `'strict'`, and the
   release then checks that Access answers on `/`.
3. Once it holds data, declare its backup, second copy and restore drill in `[platform]`.

## Checks

`bazel test //ui:check`: the site's and the Worker's type checks, lint and unit tests, the bundle size guard;
`bazel test //ui/web:ui_check` opens every page in Chromium (axe, sideways scroll, errors) at 1440, 390 and 390 night.
