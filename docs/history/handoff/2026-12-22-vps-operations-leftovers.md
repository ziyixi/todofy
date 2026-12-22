# Nothing of the retired VPS operations channel is left

Branch: claude/project-thread-vy3bo2
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Home's operations channel to the VPS is gone ([how it was retired](2026-12-22-retire-vps-operations.md)). What it left
behind went in this order:

1. The gated Infra apply deleted its Access application, policy and service token and ended with "No changes".
2. Home's release deleted its three secrets from the Worker
   ([a release does that for every Worker now](2026-12-22-delete-retired-secrets.md)): the log says
   `The Worker home holds none of:` with the three names, and Home's drift item closed by itself.
3. This change empties `RETIRED_SECRETS` in `tools/cloud-release/control.py`, so a secret under one of those names is drift
   again, and pins the private half, which drops the channel's signal from the ops policy.

`tools/cloud-config/worker-secrets.mjs` still drops the three names from an older secret map. The values nobody reads any
more are listed in the private repository's handoff.
