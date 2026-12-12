# The component library site's Access application, recorded

Branch: claude/project-thread-wdu6nt
Status: merged
Updated: 2026-12-12
Archived: 2026-12-12

## Done

- "Infra apply" created the site's owner Access application (`cloudflare_zero_trust_access_application.owner["ui"]`)
  on 2026-12-12. Its id (read in the Zero Trust dashboard's application list) and its AUD (the `kid` of the site's
  Access redirect) are recorded in `config/resources.toml`; `tools/cloud-config/generate.py` wrote them into
  `infra/ids.tf` and `ui/wrangler.toml`'s `ACCESS_AUDIENCE`, and the release now checks that Access answers on `/`.
  `tools/service-catalog/catalog.py`, `inventory.py --generate` and `.github/scripts/drift_desired.py` were rerun (the
  site's Worker gains its ACCESS_AUDIENCE binding in Home's desired state).
- `ui/deploy/deploy-vars.mjs` refuses a deploy without a well-formed AUD (`'strict'`).
- The next new app needs no dashboard login for this: `infra/scripts/infra_state.py` prints (also into the job
  summary) a created owner application's id and AUD that `config/resources.toml` lacks, from the plan after the apply
  and every later plan or reconcile, as it already did the inference token's client digest (`infra/README.md` "Adding
  an app" step 2).

## Checks

- The cloud-config, service-catalog, cloud-bootstrap, infra (with the new notices' test) and `.github/scripts` tests, `test_infra_config.py`,
  `//todofy/deploy:test_wrangler_configs_test`, Home's Worker tests and the site's tests on the branch.
- The full suite on the PR's `CI gate`.

## After the release

- The site opens through Access at `ui.ziyixi.science`, and Home's `access_not_configured` for the site clears.
