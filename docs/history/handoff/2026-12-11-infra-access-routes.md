# Access applications, tunnel paths, the gateway's client pin and the operations channel state

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- `infra/access.tf`, `infra/identity.tf`: the monorepo's owner applications and both Personal MCP application sets
  allow the GitHub identity provider alone and attach only the shared GitHub owner policy. The shared email policy
  and the one-time PIN provider stay declared for applications outside this repository. The MCP OAuth redirect list
  keeps the Claude callback while ChatGPT pushes stay frozen. The operations agent's service-token policy stays
  declared, attached to no application. The Recall machine application covers the extension's upload route alone.
- `infra/platform.tf`, `infra/scripts/reconcile_policy.py`: each tunnel path rule starts with `^`.
- Codex gateway client pin: the public output `codex_gateway_client_digest`, `config/resources.toml`
  `[access_client_digests]` (exported by bootstrap, compared by `infra_state.py` on every plan, which prints the value
  to record), baked by the image as `access_client_digest`; `ziyixi_access.AccessVerifier(client_digest=...)` then
  admits that service token alone. Without a recorded value the gateway behaves as before.
- `.github/scripts/ops_bindings.py`: the private configs' binding surface (own objects plus the listed public
  entrypoints and props), checked where `private-check.yml` already runs it; codes only in the log.
- Deployment daemon: refused operations settings at startup turn that channel off and the daemon keeps serving;
  `NodeStatus.ops_channel = "invalid"` reaches Fleet as `ops_channel_invalid` (a Home warning).

## Next

- `handoff/infra-access-routes-acceptance.md`: the Infra apply, recording the digest, and the live checks.
