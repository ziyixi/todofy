# OpenTofu 1.13.12

Branch: claude/deps-opentofu-20261221
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: infra, dependencies

## Done

- Weekly dependency run. OpenTofu 1.12.6 → 1.13.12 in `.opentofu-version`, both archives in `MODULE.bazel` (checksums
  match the release's own list), `required_version`, the state bootstrap's version gate and the documents.
- Changelog checked: 1.13 removes the WinRM connection type and changes `base64gzip` output; `infra/` uses neither, nor
  a provisioner or bastion. The 1.13.2, 1.13.10 and 1.13.12 security fixes are the reason not to wait.
- The Cloudflare provider stays at 5.25.0 and `.terraform.lock.hcl` does not change.

## Evidence

- `tofu init -backend=false` and `tofu validate` with the 1.13.12 binary accept `infra/` and leave the lock unchanged.

## After release

- The reconcile after this commit compares the live state with 1.13.12 and must report no infrastructure change.
