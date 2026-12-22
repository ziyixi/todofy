# Newsletter's models as content configuration

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

First step of pushing settings apart from code (owner, 2026-12-21): a value change is a commit to a data file, checked
by its own Bazel target, and published right after the merge without main's CI or a release.

## Work

- `newsletter/content-config/models.yaml` names the model, the writing model and the per-job efforts, with the values
  the k3s Deployment's environment had. The three environment variables are gone from the Deployment and stay as the
  fallback for a bundle without the file. A run freezes the bundle's choice; the startup preflight checks it.
- `//newsletter:settings_check` holds every test that reads the configuration for its values, with a new one that keeps
  the models inside Newsletter's list in the Router.
- Newsletter Content Config also starts on a `main` push that changes `content-config/`. It publishes unless the
  engine's own sources changed since the last tested commit, or `main` already holds a newer configuration.
- The config-sync pod polls every 120 seconds (900 before) and downloads the bundle only when the published commit
  changed, so a quiet poll is one request.
- The clean-host drill's Router stand-in lists all of Newsletter's models instead of reading the Deployment.

## After the merge

This commit changes the engine too, so the bundle is published by the run after its main CI. Then
`published:bundle.json` holds `models.yaml`, and the next run's snapshot names the same models as before.
