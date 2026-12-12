# Component library: the site's Access application, and the plain apps' toast

Branch: none
Status: follow-up
Updated: 2026-12-12

## Remaining

1. Infra apply created the site's owner Access application (`cloudflare_zero_trust_access_application.owner["ui"]`)
   on 2026-12-12; its AUD is the `kid` of the site's Access redirect. Read the application's id in the Cloudflare
   Zero Trust dashboard (Access, Applications, the one on `ui.ziyixi.science`), record both in `config/resources.toml`
   (`[access_app_ids]`, `[access_audiences]` "ui"), run `tools/cloud-config/generate.py`,
   `tools/service-catalog/catalog.py`, `tools/service-catalog/inventory.py --generate` and
   `.github/scripts/drift_desired.py` (the site's Worker gains its ACCESS_AUDIENCE binding), raise
   `ui/deploy/deploy-vars.mjs`'s guard to 'strict', and open the site through Access. Until then the Worker refuses
   every owner request (the site's README "Before its first real use").
2. The framework-free apps still draw their own toast (a dark bar at the foot of the page, `.toast`, with its own
   button): Watch, Recall and Mailsort through `@ziyixi/ui-dom`'s `toast()`, Links through its own copy. Move
   `toast()` onto the kit's `.pc-toast` in a `.pc-toast-region` with a `kitLink` action, give Links the shared one,
   and drop the apps' `.toast` rules and the plain `button` rules left only for it.

## Done

- The kit and its site (`docs/history/handoff/2026-12-12-ui-kit.md`), rule UI-KIT and Fleet, Todofy, Model Router,
  Home and Mail Hero on the kit (`docs/history/handoff/2026-12-12-ui-kit-rule.md`), planning-ui on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-planning.md`), Tasks web on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-tasks-web.md`), the plain-DOM builders with Links, Watch, Recall and
  Mailsort on them (`docs/history/handoff/2026-12-12-ui-kit-dom.md`), Storage's console on the kit with rule UI-KIT's
  ledger empty (`docs/history/handoff/2026-12-12-ui-kit-storage.md`), the plain apps' cards, numbers, meters,
  segmented controls and empty states on the kit (`docs/history/handoff/2026-12-12-ui-kit-display.md`), their text
  boxes and form rows on the kit (`docs/history/handoff/2026-12-12-ui-kit-fields.md`), their buttons on the kit
  (`docs/history/handoff/2026-12-12-ui-kit-buttons.md`).
