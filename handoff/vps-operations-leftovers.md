# Remove what the retired VPS operations channel left behind

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: dashboard, infra
Check: owner: none; an agent runs the gated Infra apply, then removes the listed entries

Home's operations channel to the VPS is gone (`docs/history/handoff/2026-12-22-retire-vps-operations.md`).

1. The Access objects are deletions, so Infra auto apply stops and the gated Infra apply does it
   ([Retiring an app](../infra/README.md#retiring-an-app)). Then their addresses leave `infra_state.py` and
   `infra_guard.py`.
2. Check on Home that the ops policy is in force and its own page opens; on Fleet that the observer reports.
3. The cleanup of unused settings is in the private repository's handoff.
4. Remove the entries of `RETIRED_BINDINGS` and `RETIRED_SECRETS` in `tools/cloud-release/control.py` once a release says
   the Worker holds them no more.
