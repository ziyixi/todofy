# Pin a private application's delivery watch

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Moves the `private` pointer to a change that lets Fleet list the arrival of one private application's settings file. The
work, its tests and the step after the merge are written down in the private repository's own handoff.

The same change corrects one sentence in [Dependency upgrades](../../dependency-upgrades.md): the runners of the private
operations download the `kubectl` and `cloudflared` entries of `platform/versions.json`, so neither may be removed.
