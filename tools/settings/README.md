# Settings push

`d1-settings.mts` writes one settings value into the D1 table `settings` of the app that reads it at run time. An app's
push script (`model-router/tools/push-settings.ts`, `dashboard/deploy/push-settings.ts`) checks its value and calls
`run`; [settings.yml](../../.github/workflows/settings.yml) starts the scripts when a value changes on `main` and every
hour. How settings reach production: [CI/CD "Settings"](../../docs/ci-cd.md#settings). `withDatabase` runs another script on
the same database: `dashboard/deploy/watch-home.ts`, which wakes the repair run when Home stopped.
