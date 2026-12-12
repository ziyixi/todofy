# Component library: the site's Access application, and the apps still to move

Branch: none
Status: follow-up
Updated: 2026-12-12

## Remaining

1. Infra apply created the site's owner Access application (`cloudflare_zero_trust_access_application.owner["ui"]`)
   on 2026-12-12; its AUD is the `kid` of the site's Access redirect. Read the application's id in the Cloudflare
   Zero Trust dashboard (Access, Applications, the one on `ui.ziyixi.science`), record both in `config/resources.toml`
   (`[access_app_ids]`, `[access_audiences]` "ui"), run `tools/cloud-config/generate.py`,
   `tools/service-catalog/catalog.py` and `tools/service-catalog/inventory.py --generate`, raise
   `ui/deploy/deploy-vars.mjs`'s guard to 'strict', and open the site through Access. Until then the Worker refuses
   every owner request (the site's README "Before its first real use").
2. Recall, Mailsort and Storage still draw the browser's own controls (the ledger
   `tools/web-controls/web_controls_baseline.json` lists them). Recall and Mailsort move onto `@ziyixi/ui-dom`'s kit
   builders as Links and Watch did (their `Host.confirm` becomes `confirmDialog`); Storage's server-written page uses
   the kit's classes directly. Each lowers the ledger with `--write-baseline`.
3. `@ziyixi/ui-dom`'s `card`, `kpi`, `meter`, `segmented` and `emptyState` still draw each app's own classes, and the
   apps' text boxes and form rows are their own: move them onto the kit's `.pc-*` markup so the framework-free apps
   read like the React ones.

## Done

- The kit and its site (`docs/history/handoff/2026-12-12-ui-kit.md`), rule UI-KIT and Fleet, Todofy, Model Router,
  Home and Mail Hero on the kit (`docs/history/handoff/2026-12-12-ui-kit-rule.md`), planning-ui on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-planning.md`), Tasks web on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-tasks-web.md`), the plain-DOM builders with Links and Watch on them
  (`docs/history/handoff/2026-12-12-ui-kit-dom.md`).
