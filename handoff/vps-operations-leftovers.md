# Remove what the retired VPS operations channel left behind

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: dashboard, infra
Check: owner: none; an agent removes the last listed entry after Home's next release

Home's operations channel to the VPS is gone (`docs/history/handoff/2026-12-22-retire-vps-operations.md`), and so are its
Access application, policy and service token: the gated Infra apply deleted them on 2026-12-22 and ended with "No changes".

1. Home's next release deletes the channel's three secrets from its Worker (`RETIRED_SECRETS` in
   `tools/cloud-release/control.py`). Then Home's configuration drift of three bindings ends, and a later release preflight
   says `RETIRED_SECRETS_GONE home`: remove the entry.
2. The cleanup of unused settings is in the private repository's handoff; the private half also drops the channel's
   signal from the ops policy and is pinned with the entry's removal.
