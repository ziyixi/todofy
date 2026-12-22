# The holds for the issue of December 22 end

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

`config/deploy.toml` held the Newsletter engine, its gateway and console, Todofy and Model Router so that the issue of
December 22 was written and sent by the versions that were running. That issue went out and was checked on the same
morning, so the five holds are gone and each unit follows main again.

After the merge the next Deploy releases them. To check then: `convergence` in `desired.json` on the `deploy-state`
branch says the five units run what they should, and the Newsletter engine reports the pushed configuration
(`newsletter/content-config/`) as the one it uses.

The same change corrects one sentence in [Dependency upgrades](../../dependency-upgrades.md): the runners of the private
operations download the `kubectl` and `cloudflared` entries of `platform/versions.json`, so neither may be removed.
