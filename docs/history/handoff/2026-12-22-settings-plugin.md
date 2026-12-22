# Pushed settings as a plugin

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Settings that reach a service apart from its releases had two readers, Model Router's and Home's, each with its own idea
of what happens to a version the service refuses. They are now one plugin.

- [`packages/settings-kit`](../../../packages/settings-kit/README.md) is the plugin `settings`: `PushedSetting` reads the
  published version, keeps the last accepted one over a version it cannot read or refuses, and says which was refused
  and why. Its interface is `common.settings.v1`.
- Model Router reads its monthly budget through it. New: the last accepted budget stays in the same table as
  `budget:accepted`, so an isolate that starts while the newest budget is refused has one. Before, it refused every
  call.
- Home reads the ops policy through it; the old reader in `dashboard/worker/src/settings.ts` is gone. The version it
  accepted is stored with its commit under the old key, so a text an earlier release stored there counts as none until
  the next read.
- `setting_refused` is a signal every service may send. Home opens an item for it, asks the service's `listSettings`
  which setting, commit and reason (one service a tick), and opens the same item for its own policy.
- The unused `[[settings]]` section of app.toml is gone from `service_sections.py`: `[plugins.settings]` says it.

After the release: Home shows no `ops_policy_invalid` and no `setting_refused`; Model Router's status has no
`setting_refused`, and its table `settings` holds `budget` and `budget:accepted`.
