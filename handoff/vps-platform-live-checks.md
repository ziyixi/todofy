# VPS delivery and connector upgrades

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: platform, vps
Check: owner: confirm the next held release resumes and the next natural connector upgrade is verified

## Runtime

- Check for a ready release and no lingering closing activity outside runs. Confirm the next scheduled
  Newsletter delivery separately.
- When a release first holds or a drain finds leftover work, verify automatic continuation with a higher
  release revision and no manual resume. Check for a restart only when leftover activity required it.

## Connector

- Use the [host convergence record](../docs/ci-cd.md#host-converge), the daemon's node status and Fleet.
  Confirm convergence completed before interpreting the connector checkpoint. A busy lock or a stored intent
  alone leaves this check open.
- Verify the first unchanged build returns `committed` with `ALREADY_ACTIVE`. For the next approved natural
  connector upgrade, expect ready, `committed` with `SWITCHED`, an active connector and current host components.
- Record only a fixed reason for rollback, refusal or failure. Follow the existing release runbook. Keep
  private-side continuity checks and policy work in the private repository.
