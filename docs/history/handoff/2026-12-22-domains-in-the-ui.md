# The console and the app switcher by domain

Branch: claude/project-thread-niwckh
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Second half of [the five domains](2026-12-22-app-domains.md): the pages show the groups that `app.toml` names. How it
is built is in [the service catalog](../../service-catalog.md#domains) and [Home's design](../../../dashboard/docs/design.md).

## Done

- The switcher's groups are the domains (region `domains` of `packages/ui-shell/src/apps.ts`), one list per group with a
  line between them and no visible heading. `[platform.switcher]` keeps only `order`.
- `dashboard.ui.v1`: `Registry.domains`, `RegistryEntry.domain`, `ListOpsItemsRequest.domain`; additive only.
- Home: 总览's grid and 应用 by group with each group's standing, 事项 filtered by group (`#/items/group/<domain>`), 用量's
  requests by group or by application. The system map keeps its positions and names the group on hover.
- `packages/ui-charts`: a matrix row may name a group; a matrix without groups is drawn as before.

## Order

After the console pull request, the registry pages and the money flow application, before the removal of the dark
scheme. The money application then needs `order = 2` and no switcher `group`.

The private commit this pins is valid under the parent before and after this change. Home's private catalogue is made
from the newest released private revision, so a private revision with `domain` in every `app.toml` has to be released
before this change's Home release; until then that release fails with `private_domains` and Deploy retries it.

## Known for one release

A page released before Home's release leaves the private rows out of its switcher until Home sends the new groups, and
the other way round. It ends with the last release of the commit.

## Checks after the merge

- Every Worker of the merged commit is released, the reconcile of the same commit is green, and Home's next check has
  run.
- The switcher shows the same groups on a public page, on Home and on a private page.
