# 组件库

统一的设计语言：令牌、组件和用法示例

Made by `python3 tools/new_app.py ui`: one Worker (`worker/`) on `ui.<zone>` that answers the owner's page
behind Access and an `Ops` entrypoint Home reads. Its catalog entry, Home tile and status binding, app switcher row,
CI release job, release action and registrations all follow [app.toml](app.toml) (`python3
tools/service-catalog/catalog.py` writes them; [docs/service-catalog.md](../docs/service-catalog.md)).

## What it serves

The component library's site (`web/`, built into the Worker's static assets): the design language every UI shares,
from `@ziyixi/ui-tokens` (colours, type, space, shape, glass, motion and touch) and one page per component of
`@ziyixi/ui-kit` ([components.toml](../packages/ui-kit/components.toml)) with live examples, their React and HTML, when
to use them, keyboard and screen-reader behaviour, and the Mac counterpart. 图表 shows every chart of
`@ziyixi/ui-charts`, and 总览页 a page put together from them, on made-up data. It holds no data and calls no API.

## Access

`infra/access.tf` declares its Access application (`[[access]]` in `app.toml`); "Infra apply" created it on 2026-12-12,
and its id and AUD are recorded in `config/resources.toml` (generated into `infra/ids.tf` and the committed
`ACCESS_AUDIENCE`). `deploy/deploy-vars.mjs` refuses a deploy without a well-formed AUD, and the release checks that
Access answers on `/`. Without a verifiable owner the Worker refuses every request and Home shows
`access_not_configured`. Once it holds data, declare its backup, second copy and restore drill in `[platform]`.

## Checks

`bazel test //ui:check` runs type checks, lint, the [tests with faults](faults/ui.fault.test.ts), the bundle size guard
and the Chromium check.
`bazel test //ui/web:ui_check` runs just the browser check at 1440 and 390.
