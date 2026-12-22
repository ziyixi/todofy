# One switch for the VPS releases

Branch: claude/project-thread-6kii5b
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Two settings outlived the [move of the VPS releases to Flux](2026-12-22-flux-vps-releases.md).

## Done

- `VPS_DEPLOY_ENABLED` alone lets the VPS services release. The KV store's own variable existed because its volume came
  first on a rebuild; the installer creates the volume now. The variable is deleted on GitHub once no run reads it.
- The systemd observer's AppArmor profile no longer grants reads of units no host runs
  ([observer policy](../../../platform/apparmor/README.md)). The previous release of the profile is a superseded one,
  which the profile installer replaces in place.
