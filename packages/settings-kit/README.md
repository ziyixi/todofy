# @ziyixi/settings-kit

The service framework's plugin `settings` ([service plugins](../../docs/service-plugins.md)): values that reach a service
apart from its releases. A setting is one file in the repository. The `settings_check` of its group judges it and the
Settings workflow publishes it a few minutes after the merge ([CI/CD](../../docs/ci-cd.md#settings)); the service reads the
newest published version while it runs.

```toml
[plugins.settings]
```

```ts
const budget = new PushedSetting({
  id: 'budget',
  parse: (body) => parseBudget(JSON.parse(body)), // throws for a text the service does not take
  read: () => settingsTable(env.DB, 'budget'),
  ttlMs: 30_000,
  kept: keptInTable(env.DB, 'budget'),
});
const value = await budget.current(); // null: the service never accepted one
```

| Part | What it does |
| --- | --- |
| `PushedSetting` | Reads the published version again after `ttlMs`. One that cannot be read or that `parse` refuses changes nothing: the last accepted one stays in force. A refusal is logged once with its reason and commit, never with the text |
| `kept` | Where a service that starts again finds the last version it accepted: `keptInTable`, a row beside the published one that is written only when the text changes, or storage of the service's own object. What it does before it ever accepted one is the app's to say |
| `SettingRefused` | What `parse` throws to name the reason, such as `limit_exceeded`; any other error is `invalid` |
| `settingsTable` | The published version in the table `settings` (`name`, `body`, `revision`, `updated_ms`) of the service's own database, which the workflow's push script writes ([tools/settings](../../tools/settings)) |
| `listSettings` | The answer of `common.settings.v1.SettingsService.ListSettings` |
| `refusedSettings` | How many settings are refused and when the oldest refused version was published, for the signal `setting_refused` of the service's status |

What stays in the app: which settings it has, what a sound value is, the hard limits no value may pass, and what it does
without a value. Access, permissions and security are never settings.

Users: Model Router (the monthly budget) and Home (the ops policy and the private apps' split directories).

`bazel test //packages/settings-kit:check` runs its tests, types and lint.
