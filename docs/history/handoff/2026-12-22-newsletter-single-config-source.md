# Newsletter: one source of configuration

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The Newsletter engine reads its models, limits, prompts, policies, workflows and templates only from the published
`newsletter/content-config/`. The older copies are gone, so a value has one place and a stale copy can no longer be
used by mistake.

## Done

- Removed from the package: the bundled policy, template, workflow and discovery files, `source_guides.py`, and the
  settings that named models, efforts, a workflow file or a discovery directory.
- Live mode refuses to start without `NEWSLETTER_CONTENT_CONFIG_DIR`. The last installed release on the volume stays
  the fallback when a newer one is not accepted.
- `newsletter.config_sync initialize` installs the published release into an empty volume. A new host therefore needs
  GitHub once before the first start; the init container starts again until it answers.
- Tests use a fixed sample in `newsletter/tests/fixtures/content-config/`. Checks of the published values are all in
  `//newsletter:settings_check`.
- `scripts/evaluate_prompts.py` asks for `--model`; it has no default model of its own.

## Kept on purpose

- `packaged` stays a legal revision word in the report and console formats. Editions made before the published
  configuration carry it in their frozen inputs, and the console still shows them.
- The feed instructions and synthetic fixtures inside the package are code data, not configuration.

## Check after the release

The config-sync pod is ready, Fleet shows the active revision, and the next daily edition is sent.
