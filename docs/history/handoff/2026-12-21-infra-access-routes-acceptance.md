# Accept the Access and tunnel updates after the Infra apply

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: infra
Check: owner: run gated Infra apply for Access/tunnel updates and record digests

## Done

Merged as `docs/history/handoff/2026-12-11-infra-access-routes.md`. The Infra apply and the digest record are pending.

## Remaining

1. Infra apply on main: the plan shows in-place updates only, to the 13 owner applications, the two operations agent
   applications, the Recall machine application and the platform tunnel configuration, plus the new output
   `codex_gateway_client_digest`. Nothing is created, replaced or destroyed.
2. After the apply: an owner application opens with the GitHub login; the Claude Personal MCP connector still lists
   its tools; the Recall extension still uploads; the next Recall release probe passes.
3. The digest the plan printed is recorded in `config/resources.toml` `[access_client_digests]`. The next Codex
   gateway image bakes it; check that the model router's inference through the gateway still answers and Home shows no
   gateway signal.
4. After the next platform release, Fleet's reports carry no `ops_channel_invalid`.

## After release

Archive this file once items 1 to 4 are observed. If an item fails, fix it forward in a small pull request.

## Disposition

The outstanding checks moved to `handoff/auth-security-live-checks.md`. Consolidation does not establish live acceptance.
