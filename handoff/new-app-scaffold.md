# A new app from one command: its own directory plus generated files

Branch: claude/project-thread-e2j4ib
Status: in-progress
Updated: 2026-12-10

## Why

- The platform onboarding plan's step 8 acceptance: `tools/new_app.py demo` makes an app that changes only `demo/`
  and files the generators write. A trial on the previous branch still needed the pnpm workspace, the audit roots, the
  catalog test data, a release action, Home's release job and two test counts edited by hand.

## Done

- `tools/new_app.py` and `tools/new-app/template/**.tmpl`: one Worker on `<id>.<zone>` behind Access (fails closed
  until its Access application exists; Home shows `access_not_configured`), an `Ops` entrypoint answering ops-v1,
  unit tests, lint, type check, deploy wrapper and a measured bundle budget. Fields come from the arguments and the next
  free places in the manifests (positions, switcher order, dev port, newest compatibility date); icons are the ones
  both the switcher and Home draw, accents ones another entry uses. Then it runs every generator and
  `pnpm install --lockfile-only`.
- `ci_jobs.standard_action`: a unit with no release action (or one whose first line is `GENERATED_ACTION`) gets one
  written from its own files; refuses shapes it cannot release (two Workers, no wrapper, no owner identity, a
  non-whole-host Access rule).
- `catalog.registration_files`: regions in `pnpm-workspace.yaml` (`app-packages`), root `BUILD.bazel` (`APP_ROOTS`) and
  `tools/BUILD.bazel` (`APP_TEST_DATA`); `catalog.py` writes until nothing is stale (Home's binding feeds CI's order).
- Home's CI release job is generated (`ci.yml` region `home-deploy`): it waits for every unit it binds, each that
  releases in the run having to succeed (the rule of the other generated jobs; before, a skipped one let Home go).
- `test_bazel_ci` and `test_private_release_workflow` take the Worker deploy count from the catalog.
- `worker_release.py`: a failed `deployments status` or `versions view` read is read again after 5, 10 and 15 s, like a
  version not yet built from this source (another thread hit such a read in production.sh).
- `//tools/new-app:new_app_test`: makes `demo` on a staged copy, puts every changed file outside `demo/` back, reruns
  the generators and requires the same bytes; then every generator check and completeness. A hand edit outside
  `demo/` fails it (tried).

## Still to do on this branch

- One CI run with `demo/` committed (the real proof across every audit), then remove it and archive this file.

## Checks

- Local: `.github/scripts/test_*.py` (all but the two local-only private ones; `test_private_release_workflow`'s
  divergent-base case fails locally on main too), tools/service-catalog and tools/cloud-release tests, Bazel
  `//tools/new-app:new_app_test`, `generated_config_test`, `account_regeneration_test`, `//tools/service-catalog/...`;
  on a tree with `demo/`: `//demo/...` (lint, type check, unit tests, bundle budget) and the shared-code guard.
