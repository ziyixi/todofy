# HPKE handoff recipient key rotation

Branch: none
Status: merged
Archived: 2026-12-15
Area: infra
Check: owner: rotate the handoff recipient key with the private runbook, then confirm one no-change Infra apply export that passes export_recipient_sha256

## Remaining (before 2026-12-15)

The `production` environment variable `VPS_BOOTSTRAP_CERT` still holds a key from before the HPKE handoff, so every
Infra apply with `export_handoff` is refused until the owner rotates it. The steps, and every one that touches the
private key, are in the private runbook. The public side is ready: `hpke-tool keygen --priv -` and `public --priv -`
keep the key off disk, and an export names the fingerprint it expects
([2026-12-14-hpke-key-off-disk](2026-12-14-hpke-key-off-disk.md)).

Done when one no-change Infra apply with `export_handoff` and `export_recipient_sha256` uploads its artifacts and one
of them decrypts; then archive this file.

## Closed

- 2026-12-15: the owner rotated the recipient key with the private runbook, and `VPS_BOOTSTRAP_CERT` now holds the
  new public key. One no-change Infra apply on main (`expect=none`, `export_handoff`, `export_recipient_sha256` naming
  that key) uploaded its artifacts, and the platform handoff decrypted with the recipient's private key. The
  downloaded file was deleted after the check.
