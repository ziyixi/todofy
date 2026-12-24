# Name the two tunnel kinds the new account drill imports

Branch: claude/project-thread-vk74dy
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24

## Changes and evidence

The New account drill failed on main since #1179: `test_provider_import_segments_match_the_resource_kind` had no entry for
`cloudflare_zero_trust_tunnel_cloudflared` and `cloudflare_zero_trust_tunnel_cloudflared_config`. Both import as
`<account_id>/<tunnel_id>` (the provider's documentation), which `known_imports` already writes; only the test's table
was short.

The test read only the addresses `config/resources.toml` records today, so ordinary CI passed. It now gives every address
of `MANAGED_ADDRESSES` a synthetic ID: without the two new rows it fails here too, with the drill's `KeyError`.

## Merge order

Independent; test only. After the merge the drill runs on main by itself and turns green.
